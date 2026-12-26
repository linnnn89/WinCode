import { isCSharpKeyword } from './CSharpIdentifiers.js';
import { maskCSharpNonCode } from './CSharpLexicalMask.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { AbortError } from './ResourceManager.js';
import { UiSourceEvidence } from './UiSourceMapper.js';

export interface UiCodeCandidate {
  file: string;
  line: number;
  snippet: string;
  fileSha256: string;
  kind: 'declaration' | 'assignment' | 'mvvm-convention';
  identifier: string;
  relatedSymbol?: string;
  nextRequest: { workspacePath?: string; task: string; scopeFiles: string[]; symbol?: string; lineRanges?: { file: string; startLine: number; endLine: number }[] };
}

export interface UiCodeEvidence {
  method: 'literal-csharp-candidates';
  runtimeSourceVerified: false;
  runtimeBuildSourceIdentity: 'unknown';
  templateResolution: 'unsupported';
  fileScanComplete: boolean;
  files: { file: string; status: string }[];
  clues: {
    nodeId: number;
    xaml: { file: string; line: number; attribute: string; value: string };
    identifier?: string;
    status: 'candidate' | 'ambiguous' | 'unsupported' | 'not-found-in-candidates';
    reason: string;
    searchComplete: boolean;
    candidateCount: number;
    candidates: UiCodeCandidate[];
  }[];
  evaluatedClues: number;
  omittedClueCount: number;
  truncated: boolean;
  limits: { maxFiles: number; maxFileBytes: number; maxTotalBytes: number; maxClues: number; maxCandidates: number; maxOutputChars: number; maxInterpolationDepth: number };
  limitations: string[];
}

export function validateCandidateCodeFiles(value: unknown): asserts value is string[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length < 1 || value.length > 8 || value.some(file =>
    typeof file !== 'string' || !file.trim() || file.length > 512 || path.isAbsolute(file) ||
    /[:\x00-\x1f]/.test(file) || file.split(/[\\/]/).some(part => part === '..') || !/\.cs$/i.test(file))) {
    throw new Error('candidateCodeFiles must contain 1–8 relative in-workspace .cs paths without parent traversal.');
  }
}

const EVENT_ATTRIBUTES = new Set(['Click', 'Checked', 'Unchecked', 'SelectionChanged']);
const BINDING_ATTRIBUTES = new Set([
  'Command', 'CommandParameter', 'IsEnabled', 'Text',
  'IsChecked', 'SelectedItem', 'SelectedIndex', 'ItemsSource', 'Visibility',
]);
const STATEMENT_KEYWORDS = /^(?:return|await|throw|yield|case|using|namespace|class|struct|interface|enum)$/;
const DECLARATION_PREFIX = /^(?:(?:public|private|protected|internal|static|readonly|virtual|override|sealed|async|partial|new|required)\s+)*[A-Za-z_][A-Za-z0-9_.<>?,\[\]]*\s*$/;

function extractBindingIdentifier(value: string): string | undefined {
  if (value.length >= 256 || !value.startsWith('{') || !value.endsWith('}')) return undefined;
  const inner = value.slice(1, -1).trim();
  // Reject nested markup extensions such as RelativeSource={...} or embedded {...} expressions.
  if (!inner || /[{}]/.test(inner)) return undefined;
  const match = /^(?:Binding|x:Bind)\s+([\s\S]+)$/.exec(inner);
  if (!match) return undefined;
  let pathExpr = match[1].split(',', 1)[0].trim();
  const pathAssign = /^Path\s*=\s*(.+)$/.exec(pathExpr);
  if (pathAssign) pathExpr = pathAssign[1].trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(pathExpr)) return undefined;
  const leaf = pathExpr.split('.').pop()!;
  return leaf.length <= 128 && !isCSharpKeyword(leaf) ? leaf : undefined;
}

function hasAdjacentAttribute(lines: string[], index: number, leftRaw: string, attrName: 'RelayCommand' | 'ObservableProperty'): boolean {
  const attrPattern = new RegExp(`\\[[^\\]]*\\b${attrName}(?:Attribute)?\\b[^\\]]*\\]`);
  if (attrPattern.test(leftRaw)) return true;
  for (let prev = index - 1; prev >= 0 && index - prev <= 8; prev--) {
    const trimmed = lines[prev].trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      if (attrPattern.test(trimmed)) return true;
      continue;
    }
    break;
  }
  return false;
}

/** Closed-file textual navigation. It neither evaluates bindings nor establishes runtime causality. */
export async function mapUiCodeCandidates(
  workspaceRoot: string, candidateCodeFiles: string[], sourceEvidence: UiSourceEvidence, signal?: AbortSignal, workspacePath?: string
): Promise<UiCodeEvidence> {
  validateCandidateCodeFiles(candidateCodeFiles);
  const result: UiCodeEvidence = {
    method: 'literal-csharp-candidates', runtimeSourceVerified: false, runtimeBuildSourceIdentity: 'unknown',
    templateResolution: 'unsupported', fileScanComplete: false, files: [], clues: [], evaluatedClues: 0,
    omittedClueCount: 0, truncated: false,
    limits: { maxFiles: 8, maxFileBytes: 256 * 1024, maxTotalBytes: 1024 * 1024, maxClues: 40, maxCandidates: 200, maxOutputChars: 16000, maxInterpolationDepth: 12 },
    limitations: [
      'Only explicit candidateCodeFiles are searched; missing matches do not establish absence.',
      'Bindings, DataContext, templates and runtime/source build identity are not resolved. A disabled state does not prove a CanExecute cause.',
      'C# matches are declaration/assignment text candidates, not semantic references. Constructor arguments do not prove command execution.',
      'Multiline or complex declarations and preprocessor conditions are not evaluated; CommunityToolkit.Mvvm [RelayCommand]/[ObservableProperty] matches are naming-convention candidates only.',
      'Interpolated raw strings or interpolation nesting beyond the reported limit make that file unsupported.',
    ],
  };
  const deadline = Date.now() + 2000;
  const checkpoint = () => {
    if (signal?.aborted) throw new AbortError();
    if (Date.now() >= deadline) throw new Error('Code candidate lookup deadline exceeded.');
  };
  checkpoint();
  const ambiguousXaml = new Set<number>();
  for (const node of sourceEvidence.nodes) {
    if (node.candidateCount > 1 || node.status === 'ambiguous') ambiguousXaml.add(node.nodeId);
    for (const xaml of node.candidates) for (const [attribute, value] of Object.entries(xaml.declarations)) {
      if (!EVENT_ATTRIBUTES.has(attribute) && !BINDING_ATTRIBUTES.has(attribute)) continue;
      if (!EVENT_ATTRIBUTES.has(attribute) && attribute !== 'Command' && !value.startsWith('{')) continue;
      result.evaluatedClues++;
      if (result.clues.length >= result.limits.maxClues) { result.truncated = true; continue; }
      const identifier = EVENT_ATTRIBUTES.has(attribute) ? /^[A-Za-z_][A-Za-z0-9_]*$/.exec(value)?.[0]
        : extractBindingIdentifier(value);
      result.clues.push({ nodeId: node.nodeId, xaml: { file: xaml.file, line: xaml.line, attribute, value },
        identifier: identifier && identifier.length <= 128 && value.length < 256 ? identifier : undefined,
        status: identifier && identifier.length <= 128 && value.length < 256 ? 'not-found-in-candidates' : 'unsupported',
        reason: 'unsupported-or-complex-xaml-value', searchComplete: false, candidateCount: 0, candidates: [],
      });
    }
  }
  const identifiers = new Set(result.clues.flatMap(clue => clue.identifier ? [clue.identifier] : []));
  const relayMethodToCommand = new Map<string, string[]>();
  const observableFieldToProp = new Map<string, string[]>();
  const registerConvention = (map: Map<string, string[]>, key: string, targetId: string) => {
    const list = map.get(key) || [];
    if (!list.includes(targetId)) list.push(targetId);
    map.set(key, list);
  };
  for (const id of identifiers) {
    if (id.endsWith('Command') && id.length > 'Command'.length) {
      const stem = id.slice(0, -'Command'.length);
      registerConvention(relayMethodToCommand, stem, id);
      registerConvention(relayMethodToCommand, `${stem}Async`, id);
    }
    if (/^[A-Z]/.test(id)) {
      const camel = id[0].toLowerCase() + id.slice(1);
      registerConvention(observableFieldToProp, `_${camel}`, id);
      registerConvention(observableFieldToProp, camel, id);
      registerConvention(observableFieldToProp, `m_${camel}`, id);
    }
  }
  const matches = new Map<string, UiCodeCandidate[]>();
  const mvvmMatches = new Map<string, UiCodeCandidate[]>();
  let matchedCandidates = 0;
  const root = await fs.realpath(workspaceRoot);
  let remainingBytes = result.limits.maxTotalBytes;
  const seen = new Set<string>();
  // Unsupported bindings need no source I/O; report that these files were not searched.
  for (const file of candidateCodeFiles) {
    checkpoint();
    if (!identifiers.size) { result.files.push({ file, status: 'not-scanned-no-supported-clues' }); continue; }
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      const real = await fs.realpath(path.resolve(root, file));
      const relative = path.relative(root, real);
      if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) {
        result.files.push({ file, status: 'outside-workspace' }); continue;
      }
      if (!/\.cs$/i.test(real)) { result.files.push({ file, status: 'not-csharp' }); continue; }
      const identity = process.platform === 'win32' ? real.toLowerCase() : real;
      if (seen.has(identity)) continue;
      seen.add(identity);
      handle = await fs.open(real, 'r');
      const before = await handle.stat();
      if (!before.isFile() || before.size > result.limits.maxFileBytes || before.size + 1 > remainingBytes) {
        result.files.push({ file, status: 'file-budget-or-not-regular' }); result.truncated = true; continue;
      }
      const buffer = Buffer.alloc(before.size + 1);
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        checkpoint();
        const read = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
        if (!read.bytesRead) break;
        bytesRead += read.bytesRead;
      }
      remainingBytes -= bytesRead;
      const after = await handle.stat();
      if (bytesRead !== before.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
        result.files.push({ file, status: 'changed-during-read' }); continue;
      }
      let source: string;
      try { source = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead)); }
      catch { result.files.push({ file, status: 'unsupported-encoding' }); continue; }
      if (source.includes('\0')) { result.files.push({ file, status: 'unsupported-encoding' }); continue; }
      const code = maskCSharpNonCode(source, checkpoint, result.limits.maxInterpolationDepth);
      if (code === null) { result.files.push({ file, status: 'unsupported-or-unclosed-literal' }); continue; }
      const fileSha256 = createHash('sha256').update(buffer.subarray(0, bytesRead)).digest('hex');
      const relativeFile = relative.replace(/\\/g, '/');
      const lines = code.split(/\r?\n/);
      const rawLines = source.split(/\r?\n/);
      let partial = false;
      for (let index = 0; index < lines.length; index++) {
        checkpoint();
        if (index >= 10000 || matchedCandidates >= result.limits.maxCandidates) { partial = true; break; }
        const line = lines[index];
        if (line.length > 2000) { partial = true; continue; }
        for (const token of line.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g)) {
          const symbolName = token[0];
          const isDirect = identifiers.has(symbolName);
          const relayTargets = relayMethodToCommand.get(symbolName);
          const observableTargets = observableFieldToProp.get(symbolName);
          if (!isDirect && !relayTargets && !observableTargets) continue;
          const leftRaw = line.slice(0, token.index).split(/[;{}]/).pop()!.trim();
          const left = leftRaw.replace(/^(?:\[[^\]]*\]\s*)+/, '').trim();
          const right = line.slice(token.index! + symbolName.length);
          const validDeclPrefix = DECLARATION_PREFIX.test(left) && !STATEMENT_KEYWORDS.test(left);
          if (isDirect) {
            const declaration = /^[\s]*(?:\(|\{|=>|[=;])/.test(right) && validDeclPrefix;
            const assignment = /^\s*=(?!=|>)/.test(right);
            if (declaration || assignment) {
              const argument = assignment ? /^\s*=\s*new\s+(?:[A-Za-z_][A-Za-z0-9_]*\.)*[A-Za-z_][A-Za-z0-9_]*(?:<[^;(){}]*>)?\s*\(\s*(?:this\.)?([A-Za-z_][A-Za-z0-9_]*)\s*(?=[,)])/.exec(right)?.[1] : undefined;
              const relatedSymbol = argument && argument.length <= 128 && !isCSharpKeyword(argument) ? argument : undefined;
              const candidate: UiCodeCandidate = {
                file: relativeFile, line: index + 1, snippet: rawLines[index].slice(Math.max(0, token.index! - 80), token.index! + 320),
                fileSha256, kind: declaration ? 'declaration' : 'assignment', identifier: symbolName, relatedSymbol,
                nextRequest: { ...(workspacePath && { workspacePath }), task: 'Inspect this source candidate; runtime binding identity is unverified.', scopeFiles: [relativeFile],
                  // A constructor argument can be a local delegate or shadowed name. Inspect the assignment first.
                  lineRanges: [{ file: relativeFile, startLine: index + 1, endLine: index + 1 }],
                },
              };
              const list = matches.get(symbolName) || []; list.push(candidate); matches.set(symbolName, list);
              matchedCandidates++;
              if (matchedCandidates >= result.limits.maxCandidates) { partial = true; break; }
            }
          }
          if (relayTargets && validDeclPrefix && /^\s*(?:<[^;{}()]+>\s*)?\(/.test(right) &&
            hasAdjacentAttribute(lines, index, leftRaw, 'RelayCommand')) {
            for (const targetId of relayTargets) {
              const candidate: UiCodeCandidate = {
                file: relativeFile, line: index + 1, snippet: rawLines[index].slice(Math.max(0, token.index! - 80), token.index! + 320),
                fileSha256, kind: 'mvvm-convention', identifier: targetId, relatedSymbol: symbolName,
                nextRequest: { ...(workspacePath && { workspacePath }), task: 'Inspect this CommunityToolkit.Mvvm convention candidate; generated code and runtime binding identity are unverified.',
                  scopeFiles: [relativeFile], lineRanges: [{ file: relativeFile, startLine: index + 1, endLine: index + 1 }],
                },
              };
              const list = mvvmMatches.get(targetId) || []; list.push(candidate); mvvmMatches.set(targetId, list);
              matchedCandidates++;
              if (matchedCandidates >= result.limits.maxCandidates) { partial = true; break; }
            }
            if (partial) break;
          }
          if (observableTargets && validDeclPrefix && /^\s*[;=]/.test(right) &&
            hasAdjacentAttribute(lines, index, leftRaw, 'ObservableProperty')) {
            for (const targetId of observableTargets) {
              const candidate: UiCodeCandidate = {
                file: relativeFile, line: index + 1, snippet: rawLines[index].slice(Math.max(0, token.index! - 80), token.index! + 320),
                fileSha256, kind: 'mvvm-convention', identifier: targetId, relatedSymbol: symbolName,
                nextRequest: { ...(workspacePath && { workspacePath }), task: 'Inspect this CommunityToolkit.Mvvm convention candidate; generated code and runtime binding identity are unverified.',
                  scopeFiles: [relativeFile], lineRanges: [{ file: relativeFile, startLine: index + 1, endLine: index + 1 }],
                },
              };
              const list = mvvmMatches.get(targetId) || []; list.push(candidate); mvvmMatches.set(targetId, list);
              matchedCandidates++;
              if (matchedCandidates >= result.limits.maxCandidates) { partial = true; break; }
            }
            if (partial) break;
          }
        }
      }
      if (partial) result.truncated = true;
      result.files.push({ file: relativeFile, status: partial ? 'partial-literal-scan' : 'scanned-literals' });
    } catch (error) {
      checkpoint();
      result.files.push({ file, status: 'unreadable' });
    } finally { await handle?.close(); }
  }
  checkpoint();
  result.fileScanComplete = result.files.length > 0 && result.files.every(file => file.status === 'scanned-literals');
  for (const clue of result.clues) {
    if (!clue.identifier) continue;
    const direct = matches.get(clue.identifier) || [];
    const convention = direct.length ? [] : (mvvmMatches.get(clue.identifier) || []);
    const candidates = direct.length ? direct : convention;
    const isConvention = !direct.length && convention.length > 0;
    const ambiguous = ambiguousXaml.has(clue.nodeId) || candidates.filter(item => item.kind === 'declaration').length > 1 ||
      new Set(candidates.map(item => item.file)).size > 1 || candidates.filter(item => item.kind === 'assignment').length > 1 ||
      candidates.filter(item => item.kind === 'mvvm-convention').length > 1;
    clue.candidateCount = candidates.length;
    clue.candidates = candidates.slice(0, 5);
    clue.searchComplete = result.fileScanComplete && sourceEvidence.fileScanComplete && !sourceEvidence.truncated;
    clue.status = ambiguous ? 'ambiguous' : candidates.length ? 'candidate' : 'not-found-in-candidates';
    clue.reason = ambiguous ? 'multiple-source-candidates'
      : candidates.length ? (isConvention ? 'mvvm-generator-convention-candidate' : 'literal-identifier-candidate')
      : clue.searchComplete ? 'no-match-in-explicit-candidates' : 'incomplete-candidate-scan';
    if (candidates.length > 5) result.truncated = true;
  }
  result.omittedClueCount = result.evaluatedClues - result.clues.length;
  while (JSON.stringify(result).length > result.limits.maxOutputChars) {
    checkpoint();
    result.truncated = true;
    const populated = [...result.clues].reverse().find(clue => clue.candidates.length > 0);
    if (populated) { populated.candidates.pop(); continue; }
    if (result.clues.length) { result.clues.pop(); result.omittedClueCount++; continue; }
    throw new Error('Code candidate metadata exceeds its output budget.');
  }
  checkpoint();
  return result;
}
