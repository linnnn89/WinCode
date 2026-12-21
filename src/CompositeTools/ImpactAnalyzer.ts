import path from 'path';
import type { OperationContext } from '../Core/OperationContext.js';
import {
  CodeReferenceQuery,
  CodeSymbol,
  SymbolReference,
  SymbolCaller,
  LOCAL_TEXT_LIMITATIONS,
  computeTypeMatchStats,
  FindSymbolsResult,
  FindReferencesResult,
  type CodeSource,
  CodeQueryError,
  type ReferenceKind,
  type SymbolLocation,
} from '../Core/CodeQueries.js';
import { WinCodeConfig } from '../Core/Config.js';

export interface AffectedComponent {
  name: string;
  file: string;
  references: number;
  sampleLines: number[];
}

/** Direct caller attributed by the semantic provider; text scans leave this empty. */
export interface ImpactCaller {
  name: string;
  kind: string;
  file: string;
  line: number;
  column?: number;
  signature?: string;
  containerName?: string;
  references: number;
  isTest: boolean;
  referenceKinds?: ReferenceKind[];
}

/** Test targets hit by a direct reference; semantic-caller uses Roslyn attribution, path uses file naming. */
export interface AffectedTest {
  name?: string;
  kind?: string;
  file: string;
  line?: number;
  references: number;
  detectedBy: 'semantic-caller' | 'path';
}

export interface ImpactReport {
  symbolLocation?: SymbolLocation;
  target: string;
  targetFile: string;
  targetKind?: string;
  referencesCount: number;
  /** Known total within the provider's query scope; null when unqueried or incompletely counted. */
  totalReferences: number | null;
  referencesTruncated: boolean | null;
  affected: string[];
  affectedComponents: AffectedComponent[];
  /** Direct callers with source locations; empty for local-text and legacy providers. */
  callers: ImpactCaller[];
  /** Direct references that land in test code; not proof that all relevant tests were found. */
  affectedTests: AffectedTest[];
  riskLevel: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL' | 'UNKNOWN';
  riskReason: string;
  confidence: 'HIGH' | 'MEDIUM' | 'UNCERTAIN';
  source: CodeSource | 'unknown';
  analysisCompleteness: 'semantic' | 'degraded' | 'unindexed' | 'incomplete';
  limitations: string[];
  uniqueResolution: boolean;
  queryComplete: boolean;
  recommendations: string[];
  formattedReport: string;

  // Backward compatibility fields
  matchedSymbols: CodeSymbol[];
  affectedFiles: string[];
  downstreamImpacts: {
    file: string;
    occurrences: number;
  }[];
}

interface QueryAssessment {
  source: CodeSource | 'unknown';
  queryComplete: boolean;
  queryError?: string;
  unique: boolean;
  typeMatchCount: number;
  truncated: boolean;
  limitations: string[];
}

/** Conservative path-only test detection for text scans and unattributed references. */
function isTestFile(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/');
  const segments = normalized.split('/');
  const directories = segments.slice(0, -1);
  if (directories.some(segment => ['test', 'tests', '__tests__', 'spec', 'specs'].includes(segment.toLowerCase()) ||
    /\.(tests?|specs?)$/i.test(segment))) return true;
  const base = segments[segments.length - 1] ?? '';
  const stem = base.replace(/\.[^.]+$/, '');
  return /\.(test|spec)$/i.test(stem) || /Tests?$/.test(stem) || /[_-]tests?$/i.test(stem);
}

export class ImpactAnalyzer {
  private queries: CodeReferenceQuery;
  private config?: WinCodeConfig;

  constructor(queries: CodeReferenceQuery, config?: WinCodeConfig) {
    this.queries = queries;
    this.config = config;
  }

  /** 文件身份以当前工作区为根；Windows 大小写和分隔符差异不能制造两个文件。 */
  private fileIdentity(file: string): string {
    const full = path.resolve(this.config?.workspaceRoot ?? process.cwd(), file.replace(/[\\/]/g, path.sep));
    return process.platform === 'win32' ? full.toLowerCase() : full;
  }

  /** Prefer the impact-specific semantic query when a provider supports caller attribution. */
  private impactReferenceQuery() {
    if (this.queries.findImpactReferencesDetailed) return this.queries.findImpactReferencesDetailed.bind(this.queries);
    return this.queries.findReferencesDetailed?.bind(this.queries);
  }

  /**
   * Estimates blast radius from uniquely resolved symbols.
   * Confidence is not derived from source alone. Zero refs / ambiguity / incomplete
   * queries return UNKNOWN and must not be treated as safe to delete.
   */
  async analyzeImpact(target: string, operation?: OperationContext, location?: SymbolLocation): Promise<ImpactReport> {
    const rawTarget = target.trim();
    if (!rawTarget) {
      throw new Error('Target parameter is required for impact analysis.');
    }

    let symbolName = rawTarget;
    let explicitFileHint: string | undefined = undefined;

    // 已选目标先由语义提供方核验快照和名称；禁止为了找回旧位置而先按名称自动重载。
    let selectedReferences: FindReferencesResult | undefined;
    if (location) {
      const detailedReferences = this.impactReferenceQuery();
      if (!detailedReferences) {
        throw new CodeQueryError('UNSUPPORTED_SYMBOL_LOCATION', 'This provider cannot validate an exact semantic location.');
      }
      selectedReferences = await detailedReferences(rawTarget, location.file, operation, location, undefined, true);
      if (selectedReferences.source !== 'roslyn') {
        throw new CodeQueryError('UNSUPPORTED_SYMBOL_LOCATION', 'Exact locations require the direct Roslyn provider.');
      }
    }

    const extMatch = rawTarget.match(/\.(cs|ts|tsx|js|jsx|py|go|rs|java)$/i);
    if (extMatch) {
      explicitFileHint = rawTarget;
      let base = path.posix.basename(rawTarget.replace(/\\/g, '/'));
      base = base.replace(/\.(xaml|designer|g|spec|test)\.[^.]+$/i, '');
      base = base.replace(/\.[^.]+$/, '');
      symbolName = base;
    }

    let symbols: CodeSymbol[] = [];
    const matchesTarget = (symbol: CodeSymbol): boolean => symbol.name === symbolName ||
      (Boolean(explicitFileHint) && process.platform === 'win32' && symbol.name.toLowerCase() === symbolName.toLowerCase()) ||
      (symbol.namePath !== undefined && symbol.namePath.replace(/^\//, '') === symbolName.replace(/^\//, ''));
    const assessment: QueryAssessment = {
      source: 'unknown',
      queryComplete: true,
      unique: false,
      typeMatchCount: 0,
      truncated: false,
      limitations: [],
    };

    if (selectedReferences?.declaration) {
      symbols = [selectedReferences.declaration];
      assessment.source = selectedReferences.source;
      assessment.queryComplete = selectedReferences.queryComplete;
    } else if (typeof this.queries.findSymbolsDetailed === 'function') {
      const match = location || explicitFileHint ? undefined : 'exact';
      const symRes: FindSymbolsResult = await this.queries.findSymbolsDetailed(symbolName, undefined, location?.file, operation, match);
      symbols = symRes.symbols || [];
      assessment.source = symRes.source || 'local-text';
      assessment.queryComplete = symRes.queryComplete !== false;
      assessment.queryError = symRes.queryError;
      assessment.truncated = Boolean(symRes.truncated);
      assessment.limitations.push(...(symRes.limitations || []));
      const stats = computeTypeMatchStats(symbols, symbolName);
      assessment.typeMatchCount = stats.typeMatchCount;
      assessment.unique = stats.uniqueTypeMatch;
    } else {
      symbols = await this.queries.findSymbols(symbolName, undefined, operation);
      assessment.source = 'local-text';
      const stats = computeTypeMatchStats(symbols, symbolName);
      assessment.typeMatchCount = stats.typeMatchCount;
      assessment.unique = stats.uniqueTypeMatch;
    }

    if (location) {
      symbols = symbols.filter(symbol => symbol.location?.snapshotId === location.snapshotId &&
        this.fileIdentity(symbol.location.project) === this.fileIdentity(location.project) &&
        this.fileIdentity(symbol.location.file) === this.fileIdentity(location.file) && symbol.location.position === location.position);
      if (!symbols.length && assessment.truncated)
        throw new CodeQueryError('HOST_VERSION_MISMATCH', 'This provider cannot verify the selected declaration within its candidate limit. Update the Code Host.');
      if (symbols.length !== 1) {
        throw new CodeQueryError('SNAPSHOT_STALE', 'Selected declaration is no longer in this search snapshot; search and select again.');
      }
      assessment.unique = true;
      assessment.typeMatchCount = 1;
      // Once the exact declaration is verified, only truncation of its references affects coverage.
      assessment.truncated = false;
    } else if (explicitFileHint) {
      const hintBase = path.posix.basename(explicitFileHint.replace(/\\/g, '/'));
      const hasDir = explicitFileHint.includes('/') || explicitFileHint.includes('\\');
      // 只有纯文件名才允许候选匹配；提供目录后必须精确匹配工作区文件，禁止后缀猜测。
      const inFile = symbols.filter(s => s.file && (hasDir
        ? this.fileIdentity(s.file) === this.fileIdentity(explicitFileHint!)
        : this.fileIdentity(path.posix.basename(s.file.replace(/\\/g, '/'))) === this.fileIdentity(hintBase)));

      if (inFile.length > 0) {
        symbols = inFile;
        const distinctFiles = new Set(inFile.map(s => JSON.stringify([
          this.fileIdentity(s.file), s.location?.project ? this.fileIdentity(s.location.project) : null,
        ])));
        if (distinctFiles.size > 1) {
          // Ambiguous: multiple files match the filename hint
          assessment.unique = false;
          assessment.typeMatchCount = distinctFiles.size;
        } else {
          // Exactly one file matched: check symbol uniqueness within this file
          const stats = computeTypeMatchStats(inFile, symbolName);
          if (stats.uniqueTypeMatch) {
            assessment.unique = true;
            assessment.typeMatchCount = 1;
          } else {
            const exact = inFile.filter(matchesTarget);
            if (exact.length === 1) {
              assessment.unique = true;
              assessment.typeMatchCount = 1;
            } else {
              assessment.unique = false;
              assessment.typeMatchCount = exact.length;
            }
          }
        }
      } else {
        symbols = [];
        assessment.unique = false;
        assessment.typeMatchCount = 0;
      }
    } else if (assessment.source === 'roslyn') {
      // Older hosts can return substring matches. A truncated list cannot prove uniqueness.
      symbols = symbols.filter(symbol => symbol.name === symbolName);
      assessment.unique = symbols.length === 1 && !assessment.truncated;
    } else if (!assessment.unique) {
      const exact = symbols.filter(matchesTarget);
      if (assessment.typeMatchCount === 0 && exact.length === 1) {
        assessment.unique = true;
      }
    }

    if (assessment.source === 'roslyn' && !assessment.unique)
      return this.unresolvedReport(rawTarget, symbolName, assessment, symbols);

    let matchedSymbol: CodeSymbol | undefined;
    if (symbols.length > 0) {
      matchedSymbol =
        symbols.find(
          (s) =>
            matchesTarget(s) &&
            ['class', 'interface', 'struct', 'enum'].includes((s.kind || '').toLowerCase())
        ) ||
        symbols.find(matchesTarget) ||
        symbols[0];
    }

    const isSymbolDeclared = Boolean(matchedSymbol);
    if (!isSymbolDeclared) {
      return this.unresolvedReport(rawTarget, symbolName, assessment, symbols);
    }

    if (!assessment.unique) {
      assessment.limitations.unshift(
        `目标 "${symbolName}" 未能唯一解析（${assessment.typeMatchCount} 个同名类型）。混合引用不能作为影响面证据。`
      );
    }

    let targetFile = '';
    if (matchedSymbol?.file) {
      targetFile = path.posix.basename(matchedSymbol.file.replace(/\\/g, '/'));
    } else if (explicitFileHint) {
      targetFile = path.basename(explicitFileHint);
    } else {
      targetFile = `${symbolName}.cs`;
    }

    let refs: SymbolReference[] = [];
    let referenceCallers: SymbolCaller[] = [];
    let totalReferences: number | null = null;
    let referencesTruncated: boolean | null = null;
    // 精确 Roslyn 定位允许收集局部引用；风险/置信度仍保留 queryComplete=false 的 UNKNOWN 限制。
    const detailedReferences = this.impactReferenceQuery();
    if (assessment.unique && (assessment.queryComplete || matchedSymbol?.location) && !assessment.truncated && detailedReferences) {
      const refRes: FindReferencesResult = selectedReferences ?? (matchedSymbol?.location ? await detailedReferences(
        matchedSymbol.name, matchedSymbol.file, operation, matchedSymbol.location
      ) : await detailedReferences(matchedSymbol?.namePath ?? symbolName, matchedSymbol?.file, operation));
      refs = refRes.references || [];
      referenceCallers = refRes.callers || [];
      // Roslyn counts the snapshot before slicing; an incomplete text scan only knows its returned matches.
      totalReferences = refRes.source === 'roslyn' || refRes.queryComplete ? refRes.totalReferences : null;
      referencesTruncated = refRes.truncated;
      if (refRes.source) assessment.source = refRes.source;
      if (refRes.queryComplete === false) {
        assessment.queryComplete = false;
        assessment.queryError = refRes.queryError || assessment.queryError;
      }
      if (refRes.truncated) {
        assessment.truncated = true;
        assessment.queryComplete = false;
      }
      if (refRes.limitations) {
        assessment.limitations.push(...refRes.limitations);
      }
    } else if (assessment.unique && assessment.queryComplete && !assessment.truncated) {
      refs = await this.queries.findReferences(symbolName, undefined, operation);
    }

    const referencesCount = refs.length;
    const componentMap = new Map<string, AffectedComponent>();
    const fileMap = new Map<string, { file: string; occurrences: number }>();

    for (const ref of refs) {
      const normalizedFile = ref.file.replace(/\\/g, '/');
      const fileKey = this.fileIdentity(ref.file);
      const fileEntry = fileMap.get(fileKey) ?? { file: normalizedFile, occurrences: 0 };
      fileEntry.occurrences++;
      fileMap.set(fileKey, fileEntry);

      // 文件名仅用于展示；链接源码在不同项目中也属于不同组件。
      const isInternal = matchedSymbol?.file && fileKey === this.fileIdentity(matchedSymbol.file) &&
        (!ref.project || !matchedSymbol.location?.project || this.fileIdentity(ref.project) === this.fileIdentity(matchedSymbol.location.project));
      const componentKey = JSON.stringify([ref.project ? this.fileIdentity(ref.project) : null, fileKey]);

      const compName = this.extractComponentName(normalizedFile);

      if (!isInternal) {
        if (!componentMap.has(componentKey)) {
          componentMap.set(componentKey, {
            name: compName,
            file: normalizedFile,
            references: 0,
            sampleLines: [],
          });
        }
        const item = componentMap.get(componentKey)!;
        item.references++;
        if (item.sampleLines.length < 5 && ref.line) {
          item.sampleLines.push(ref.line);
        }
      }
    }

    const affectedComponents = Array.from(componentMap.values()).sort(
      (a, b) => b.references - a.references
    );
    const affected = affectedComponents.map((c) => c.name);
    const downstreamImpacts = Array.from(fileMap.values());
    const affectedFiles = downstreamImpacts.map(item => item.file);
    const callers = this.buildCallers(referenceCallers, refs);
    const affectedTests = this.buildAffectedTests(referenceCallers, refs);

    const { riskLevel, riskReason, confidence } = this.calculateRisk(
      symbolName,
      targetFile,
      referencesCount,
      affectedComponents.length,
      affected,
      assessment
    );

    const analysisCompleteness = this.completeness(isSymbolDeclared, assessment);
    const limitations = this.mergeLimitations(assessment, referencesCount, riskLevel);

    const recommendations = this.generateRecommendations(
      symbolName,
      targetFile,
      riskLevel,
      affected,
      referencesCount,
      assessment,
      affectedTests
    );

    const formattedReport = this.formatReport({
      targetFile,
      referencesCount,
      totalReferences,
      referencesTruncated,
      affected,
      callers,
      affectedTests,
      riskLevel,
      recommendations,
      source: assessment.source,
      confidence,
      analysisCompleteness,
      limitations,
      uniqueResolution: assessment.unique,
      queryComplete: assessment.queryComplete,
    });

    return {
      target: rawTarget,
      targetFile,
      targetKind: matchedSymbol?.kind,
      ...(matchedSymbol?.location ? { symbolLocation: matchedSymbol.location } : {}),
      referencesCount,
      totalReferences,
      referencesTruncated,
      affected,
      affectedComponents,
      callers,
      affectedTests,
      riskLevel,
      riskReason,
      confidence,
      source: assessment.source,
      analysisCompleteness,
      limitations,
      uniqueResolution: assessment.unique,
      queryComplete: assessment.queryComplete,
      recommendations,
      formattedReport,
      matchedSymbols: symbols,
      affectedFiles,
      downstreamImpacts,
    };
  }

  private buildCallers(providerCallers: SymbolCaller[], refs: SymbolReference[]): ImpactCaller[] {
    const kindsByCaller = new Map<number, Set<ReferenceKind>>();
    for (const reference of refs) {
      if (reference.callerId === undefined || !reference.referenceKind) continue;
      const kindSet = kindsByCaller.get(reference.callerId) ?? new Set<ReferenceKind>();
      kindSet.add(reference.referenceKind);
      kindsByCaller.set(reference.callerId, kindSet);
    }
    return providerCallers.map(caller => {
      const kinds = kindsByCaller.get(caller.id);
      return {
        name: caller.name,
        kind: caller.kind,
        file: caller.file.replace(/\\/g, '/'),
        line: caller.line,
        ...(caller.column !== undefined ? { column: caller.column } : {}),
        ...(caller.containerName ? { containerName: caller.containerName } : {}),
        ...(caller.signature ? { signature: caller.signature } : {}),
        references: caller.referenceCount,
        isTest: caller.isTest,
        ...(kinds && kinds.size > 0 ? { referenceKinds: Array.from(kinds) } : {}),
      };
    });
  }

  private buildAffectedTests(providerCallers: SymbolCaller[], refs: SymbolReference[]): AffectedTest[] {
    const tests: AffectedTest[] = [];
    const semanticCallerIds = new Set(providerCallers.map(caller => caller.id));
    const semanticFiles = new Set(providerCallers.filter(caller => caller.isTest).map(caller => this.fileIdentity(caller.file)));
    for (const caller of providerCallers) {
      if (!caller.isTest) continue;
      tests.push({
        name: caller.name,
        kind: caller.kind,
        file: caller.file.replace(/\\/g, '/'),
        line: caller.line,
        references: caller.referenceCount,
        detectedBy: 'semantic-caller',
      });
    }
    // Text scans and unattributed references can only report test files by naming convention.
    const pathCounts = new Map<string, { line?: number; count: number }>();
    for (const reference of refs) {
      if (reference.callerId !== undefined && semanticCallerIds.has(reference.callerId)) continue;
      const file = reference.file.replace(/\\/g, '/');
      // 同一测试文件已由 semantic-caller 收录时不再追加 path 条目，避免一个文件重复出现。
      if (semanticFiles.has(this.fileIdentity(file))) continue;
      if (!isTestFile(file)) continue;
      const entry = pathCounts.get(file) ?? { line: reference.line, count: 0 };
      entry.count++;
      pathCounts.set(file, entry);
    }
    for (const [file, entry] of pathCounts) {
      tests.push({ file, ...(entry.line ? { line: entry.line } : {}), references: entry.count, detectedBy: 'path' });
    }
    return tests.sort((a, b) => b.references - a.references || a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0));
  }

  private unresolvedReport(
    rawTarget: string,
    symbolName: string,
    assessment: QueryAssessment,
    symbols: CodeSymbol[]
  ): ImpactReport {
    const riskLevel: 'UNKNOWN' = 'UNKNOWN';
    const confidence: 'UNCERTAIN' = 'UNCERTAIN';
    const needsSelection = assessment.source === 'roslyn' && (symbols.length > 0 || assessment.truncated);
    const analysisCompleteness = needsSelection ? 'incomplete' : 'unindexed';
    const limitations = [
      needsSelection ? '目标未能唯一解析，尚未查询引用。请选定声明后传入其 symbolLocation。'
        : '未在工作区索引中找到符号声明，无法验证下游影响，切勿直接假设可安全重构或删除。',
      ...(needsSelection && assessment.truncated ? ['声明候选列表已截断。'] : []),
      ...(assessment.source === 'local-text' ? LOCAL_TEXT_LIMITATIONS : []),
      ...assessment.limitations,
    ];
    const riskReason = needsSelection ? `The available declarations do not uniquely identify "${symbolName}". References have not been queried.`
      : `Symbol "${symbolName}" was not found in workspace index. Downstream impact and references cannot be reliably verified. Do NOT assume it is safe to refactor or delete.`;
    const recommendations = needsSelection ? ['Select the intended declaration and repeat the analysis with its symbolLocation.'] : [
      `Verify symbol spelling ("${symbolName}") or ensure the defining file is indexed.`,
      `Check if the symbol is dynamically loaded, reflected, or defined in an external dependency.`,
      `Perform manual call site verification before modifying or deleting code.`,
    ];
    const targetFile = `${symbolName} (unresolved)`;
    const formattedReport = this.formatReport({
      targetFile,
      referencesCount: 0,
      totalReferences: null,
      referencesTruncated: null,
      affected: [],
      callers: [],
      affectedTests: [],
      riskLevel,
      recommendations,
      source: assessment.source,
      confidence,
      analysisCompleteness,
      limitations,
      uniqueResolution: false,
      queryComplete: assessment.queryComplete,
    });

    return {
      target: rawTarget,
      targetFile,
      targetKind: undefined,
      referencesCount: 0,
      totalReferences: null,
      referencesTruncated: null,
      affected: [],
      affectedComponents: [],
      callers: [],
      affectedTests: [],
      riskLevel,
      riskReason,
      confidence,
      source: assessment.source,
      analysisCompleteness,
      limitations,
      uniqueResolution: false,
      queryComplete: assessment.queryComplete,
      recommendations,
      formattedReport,
      matchedSymbols: symbols,
      affectedFiles: [],
      downstreamImpacts: [],
    };
  }

  private completeness(
    declared: boolean,
    assessment: QueryAssessment
  ): ImpactReport['analysisCompleteness'] {
    if (!declared) return 'unindexed';
    if (!assessment.queryComplete || assessment.truncated) return 'incomplete';
    if (assessment.source === 'roslyn') return 'semantic';
    return 'degraded';
  }

  private mergeLimitations(
    assessment: QueryAssessment,
    referencesCount: number,
    riskLevel: ImpactReport['riskLevel']
  ): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of assessment.limitations) {
      if (item && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
    if (!assessment.unique) {
      const msg = '目标符号未唯一解析，不得将当前引用集合当作完整影响面。';
      if (!seen.has(msg)) out.push(msg);
    }
    if (referencesCount === 0 || riskLevel === 'UNKNOWN') {
      const msg = '未找到引用不得直接解释为“无影响”或“低风险”，也不得视为可安全删除。';
      if (!seen.has(msg)) out.push(msg);
    }
    if ((assessment.source === 'roslyn') && (!assessment.queryComplete || assessment.truncated)) {
      const msg = '语义提供方已返回结果，但查询不完整或可能截断，可信度不能只看供应方。';
      if (!seen.has(msg)) out.push(msg);
    }
    return out;
  }

  private extractComponentName(filePath: string): string {
    const base = path.basename(filePath);
    const withoutExt = base.replace(/\.[^.]+$/, '');

    if (['index', 'mod', 'main', 'program'].includes(withoutExt.toLowerCase())) {
      const parentDir = path.basename(path.dirname(filePath));
      if (parentDir && parentDir !== '.' && parentDir !== '/') {
        return parentDir;
      }
    }

    return withoutExt.replace(/\.xaml$/i, '');
  }

  /**
   * Confidence is derived from unique resolution and query completeness, not from source alone.
   * Zero references never become LOW / safe-to-refactor.
   */
  private calculateRisk(
    symbolName: string,
    targetFile: string,
    referencesCount: number,
    affectedComponentsCount: number,
    affected: string[],
    assessment: QueryAssessment
  ): {
    riskLevel: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL' | 'UNKNOWN';
    riskReason: string;
    confidence: 'HIGH' | 'MEDIUM' | 'UNCERTAIN';
  } {
    const confidence = this.deriveConfidence(assessment, referencesCount);

    if (!assessment.unique) {
      return {
        riskLevel: 'UNKNOWN',
        riskReason: `Symbol "${symbolName}" is not uniquely resolved (${assessment.typeMatchCount} type matches). Do not treat mixed hits as a blast radius.`,
        confidence: 'UNCERTAIN',
      };
    }

    if (!assessment.queryComplete || assessment.truncated) {
      return {
        riskLevel: 'UNKNOWN',
        riskReason: `Impact query is incomplete${assessment.queryError ? ` (${assessment.queryError})` : ''}. Zero or partial references are not evidence of low risk.`,
        confidence: 'UNCERTAIN',
      };
    }

    if (referencesCount === 0) {
      return {
        riskLevel: 'UNKNOWN',
        riskReason: `No references were returned for "${symbolName}". This is not proof of zero impact or that the symbol is safe to refactor or delete.`,
        confidence: 'UNCERTAIN',
      };
    }

    const isCoreModule =
      /(Service|Manager|Store|Repository|Gateway|Context|Router|Core|Client)$/i.test(symbolName) ||
      /(Core|Gateway|Services|Data|Database|Infrastructure)/i.test(targetFile);

    if (referencesCount > 30 || affectedComponentsCount >= 7) {
      return {
        riskLevel: 'CRITICAL',
        riskReason: `Massive blast radius: ${referencesCount} references across ${affectedComponentsCount} external components. High danger of cascading failures.`,
        confidence,
      };
    }

    if (
      referencesCount > 10 ||
      affectedComponentsCount >= 3 ||
      (isCoreModule && referencesCount >= 6)
    ) {
      return {
        riskLevel: 'HIGH',
        riskReason: `High coupling detected: ${referencesCount} references across ${affectedComponentsCount} components (${affected.slice(0, 3).join(', ')}). Breaking changes will ripple into consumers.`,
        confidence,
      };
    }

    if (referencesCount > 3 || affectedComponentsCount >= 2) {
      return {
        riskLevel: 'MEDIUM',
        riskReason: `Moderate coupling: ${referencesCount} references in ${affectedComponentsCount} components. Call sites require coordinated updates.`,
        confidence,
      };
    }

    return {
      riskLevel: 'LOW',
      riskReason: `Localized impact: ${referencesCount} references in ${affectedComponentsCount} external component(s). Public contracts should still be preserved.`,
      confidence,
    };
  }

  private deriveConfidence(
    assessment: QueryAssessment,
    referencesCount: number
  ): 'HIGH' | 'MEDIUM' | 'UNCERTAIN' {
    if (!assessment.unique || !assessment.queryComplete || assessment.truncated || referencesCount === 0) {
      return 'UNCERTAIN';
    }
    if (assessment.source === 'roslyn') {
      return 'HIGH';
    }
    return 'MEDIUM';
  }

  private generateRecommendations(
    symbolName: string,
    targetFile: string,
    riskLevel: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL' | 'UNKNOWN',
    affected: string[],
    referencesCount: number,
    assessment: QueryAssessment,
    affectedTests: AffectedTest[] = []
  ): string[] {
    const recs: string[] = [];

    if (riskLevel === 'UNKNOWN' || !assessment.unique || !assessment.queryComplete || referencesCount === 0) {
      recs.push(`Locate the exact symbol definition and verify call sites before modifying "${symbolName}".`);
      recs.push('Do not delete or rename based on a missing or incomplete reference list.');
      recs.push(`Run tests and search for reflection/DI registrations that mention ${symbolName}.`);
      return recs;
    }

    if (riskLevel === 'CRITICAL' || riskLevel === 'HIGH') {
      const interfaceName = symbolName.startsWith('I') ? symbolName : `I${symbolName}`;
      recs.push(`Add interface (${interfaceName}) before modifying concrete implementation to decouple callers.`);
    } else if (riskLevel === 'MEDIUM') {
      recs.push(`Preserve existing method signatures or add non-breaking overloads to maintain compatibility.`);
    } else {
      recs.push(`Perform targeted modifications while keeping public contract intact.`);
    }

    const hasPersistence = affected.some((a) =>
      /(Save|Store|Memory|Db|Database|Repo|Persistence|Session|Cache)/i.test(a)
    );
    const hasUI = affected.some((a) =>
      /(View|Window|Dialog|Presenter|Page|Panel|Control)/i.test(a)
    );

    if (hasPersistence && (riskLevel === 'HIGH' || riskLevel === 'CRITICAL')) {
      recs.push(`Split persistence layer from state/business logic to isolate data mutations and side effects.`);
    } else if (hasUI && (riskLevel === 'HIGH' || riskLevel === 'CRITICAL')) {
      recs.push(`Decouple UI presentation components from domain logic using command patterns or event buses.`);
    } else if (affected.length >= 3) {
      recs.push(`Isolate high-impact callers (${affected.slice(0, 2).join(', ')}) with adapter layers or facade boundaries.`);
    } else {
      recs.push(`Verify caller assumptions in ${affected.length > 0 ? affected[0] : 'local module'}.`);
    }

    if (affected.length > 0) {
      recs.push(`Update tests covering caller workflows in: ${affected.slice(0, 3).join(', ')}.`);
    } else {
      recs.push(`Run existing unit and regression tests to verify zero behavioral regressions.`);
    }

    if (affectedTests.length > 0) {
      const labels = affectedTests.slice(0, 3).map(test => test.name ? `${test.file}::${test.name}` : test.file);
      recs.push(`Run affected tests first: ${labels.join(', ')}${affectedTests.length > 3 ? ` (+${affectedTests.length - 3} more)` : ''}.`);
    }

    return recs;
  }

  private formatReport(data: {
    targetFile: string;
    referencesCount: number;
    totalReferences: number | null;
    referencesTruncated: boolean | null;
    affected: string[];
    callers?: ImpactCaller[];
    affectedTests?: AffectedTest[];
    riskLevel: string;
    recommendations: string[];
    source?: string;
    confidence?: string;
    analysisCompleteness?: string;
    limitations?: string[];
    uniqueResolution?: boolean;
    queryComplete?: boolean;
  }): string {
    const affectedLines =
      data.affected.length > 0
        ? data.affected.map((a) => `- ${a}`).join('\n')
        : '- (None reported; not proof of zero impact)';

    const recLines = data.recommendations.map((r, i) => `${i + 1}. ${r}`).join('\n');

    const lines = [
      `# Impact Analysis`,
      ``,
      `Target:`,
      `${data.targetFile}`,
      ``,
      `References:`,
      `${data.referencesCount}`,
      `(Returned references; affected components below are derived from these entries.)`,
      ``,
      `Known reference total in query scope:`,
      `${data.totalReferences ?? 'Unknown'}`,
      ``,
      `Reference results truncated:`,
      `${data.referencesTruncated ?? 'Unknown'}`,
      ``,
      `Affected:`,
      `${affectedLines}`,
      ``,
      `Risk:`,
      `${data.riskLevel}`,
    ];

    if (data.confidence) {
      lines.push(``, `Confidence:`, `${data.confidence}`);
    }

    if (data.source) {
      lines.push(``, `Source:`, `${data.source}`);
    }

    if (data.uniqueResolution !== undefined) {
      lines.push(``, `Unique Resolution:`, `${data.uniqueResolution}`);
    }

    if (data.queryComplete !== undefined) {
      lines.push(``, `Query Complete:`, `${data.queryComplete}`);
    }

    if (data.analysisCompleteness) {
      lines.push(``, `Analysis Completeness:`, `${data.analysisCompleteness}`);
    }

    if (data.limitations && data.limitations.length > 0) {
      lines.push(``, `Limitations:`, data.limitations.map((l) => `- ${l}`).join('\n'));
    }

    if (data.callers && data.callers.length > 0) {
      const shown = data.callers.slice(0, 20).map(caller =>
        `- ${caller.containerName ? `${caller.containerName}.` : ''}${caller.name} (${caller.kind}, ${caller.file}:${caller.line}, ${caller.references} reference(s))`);
      if (data.callers.length > 20) shown.push(`- (${data.callers.length - 20} more caller(s) omitted)`);
      lines.push(``, `Callers:`, shown.join('\n'));
    }

    if (data.affectedTests && data.affectedTests.length > 0) {
      lines.push(``, `Affected tests:`, data.affectedTests.map(test =>
        `- ${test.file}${test.name ? `::${test.name}` : ''} (${test.references} reference(s), detected by ${test.detectedBy})`).join('\n'));
    }

    lines.push(``, `Recommended:`, `${recLines}`);

    return lines.join('\n');
  }
}
