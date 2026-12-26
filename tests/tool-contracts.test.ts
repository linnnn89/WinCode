import { it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { getDefaultConfig, parseCapabilities, type WinCodeCapability } from '../src/Core/Config.js';
import { ToolRouter } from '../src/Core/ToolRouter.js';
import { WinCodeMcpServer } from '../src/Gateway/McpServer.js';
import { ToolRegistry } from '../src/Gateway/ToolRegistry.js';
import { WINCODE_TOOLS, toolsContractHash } from '../src/Gateway/Protocol.js';
import type { FindReferencesResult } from '../src/Core/CodeQueries.js';

async function fixture(
  run: (client: Client, router: ToolRouter, admissions: () => number) => Promise<void>,
  capabilities?: readonly WinCodeCapability[],
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wincode-tool-contract-'));
  const config = getDefaultConfig(root);
  if (capabilities) config.capabilities = capabilities;

  config.adapters.flaui.enabled = false;
  config.adapters.repomix.useCli = false;
  const router = new ToolRouter(config);
  let admitted = 0;
  router.acquireRequestSlot = async () => { admitted++; };
  router.endRequest = () => {};
  const server = new WinCodeMcpServer(router);
  const client = new Client({ name: 'all-tools-contract', version: '1' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([client.connect(left), (server as any).server.connect(right)]);
    await run(client, router, () => admitted);
  } finally {
    await client.close();
    await server.stop();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

it('MCP reference output budgets escaped source text and preserves known counts', async t => fixture(async (client, router) => {
  const directory = 'nested-' + 'long-path-'.repeat(6);
  const file = path.join(directory, '中文-references.ts');
  const preview = `Target(${JSON.stringify('引号" 反斜杠\\ 制表符\t 😀'.repeat(40))});`;
  await fs.mkdir(path.join(router.config.workspaceRoot, directory));
  await fs.writeFile(path.join(router.config.workspaceRoot, file), Array.from({ length: 120 }, () => preview).join('\n'));
  const counts: number[] = [];
  for (const budget of [2048, undefined, 32768]) {
    const response: any = await client.callTool({ name: 'wincode_find_references', arguments: {
      symbolName: 'Target', ...(budget === undefined ? {} : { maxOutputChars: budget }),
    } });
    const body = JSON.parse(response.content[0].text);
    assert.notEqual(response.isError, true, JSON.stringify(body));
    assert.ok(response.content[0].text.length <= (budget ?? 8000));
    assert.equal(body.totalReferences, 120);
    assert.equal(body.returnedReferences, body.references.length);
    assert.ok(body.references.length > 0 && body.references.length < 120);
    assert.equal(body.source, 'local-text'); assert.equal(body.queryComplete, false);
    assert.equal(body.truncated, true); assert.deepEqual(body.outputOmissions, ['references']);
    assert.equal(body.limits.maxOutputChars, budget ?? 8000);
    for (const reference of body.references) {
      assert.equal(reference.file.replaceAll('\\', '/'), file.replaceAll('\\', '/'));
      assert.equal(reference.preview, preview);
      assert.ok(reference.line >= 1 && reference.line <= 120);
    }
    counts.push(body.references.length);
    t.diagnostic(JSON.stringify({ budget: budget ?? 8000, textChars: response.content[0].text.length, returned: body.returnedReferences, total: body.totalReferences }));
  }
  assert.ok(counts[0] < counts[1] && counts[1] < counts[2]);
  const empty: any = await client.callTool({ name: 'wincode_find_references', arguments: { symbolName: 'Missing' } });
  const emptyBody = JSON.parse(empty.content[0].text);
  assert.equal(emptyBody.totalReferences, 0); assert.equal(emptyBody.returnedReferences, 0);
  assert.equal(emptyBody.truncated, false); assert.equal(emptyBody.queryComplete, true);
  assert.deepEqual(emptyBody.outputOmissions, []);
}));

it('MCP reference budgets retain candidate identity, omission counts and required metadata', async () => fixture(async (client, router) => {
  const location = { snapshotId: 'a'.repeat(32), project: 'App.csproj', file: 'Target.cs', position: 13 };
  const source: FindReferencesResult = {
    symbolName: 'Target', source: 'roslyn', totalReferences: 0, references: [], resolution: 'ambiguous',
    analysisCompleteness: 'incomplete', queryComplete: false, truncated: false,
    limitations: ['Loaded snapshot only; generated and external callers are not covered.'],
    candidates: Array.from({ length: 40 }, (_, index) => ({ name: 'Target', kind: 'class', file: `src/${index}/Target.cs`, line: 1,
      signature: 'class Target /* ' + '"\\😀'.repeat(80) + ' */', location: { ...location, file: `src/${index}/Target.cs` } })),
    candidateCount: 40, candidatesTruncated: false,
    fileIssues: Array.from({ length: 12 }, (_, index) => ({ path: `src/${index}.cs`, reason: 'Cannot read source. '.repeat(20) })),
    fileIssuesOmitted: 3,
  };
  const original = structuredClone(source);
  router.findCodeReferences = async () => source;
  const response: any = await client.callTool({ name: 'wincode_find_references', arguments: { symbolName: 'Target', maxOutputChars: 4096 } });
  const body = JSON.parse(response.content[0].text);
  assert.notEqual(response.isError, true); assert.ok(response.content[0].text.length <= 4096);
  assert.equal(body.resolution, 'ambiguous'); assert.equal(body.totalReferences, 0); assert.equal(body.candidateCount, 40);
  assert.ok(body.candidates.length > 0 && body.candidates.length < 40); assert.equal(body.candidatesTruncated, true);
  assert.equal(body.truncated, true); assert.equal(body.queryComplete, false);
  assert.deepEqual(body.candidates, original.candidates!.slice(0, body.candidates.length));
  assert.deepEqual(body.limitations, original.limitations);
  assert.equal(body.fileIssues.length + body.fileIssuesOmitted, 15);
  assert.ok(body.outputOmissions.includes('candidates')); assert.ok(body.outputOmissions.includes('fileIssues'));
  assert.deepEqual(source, original, 'formatting must not mutate query evidence shared with other consumers');

  const required: FindReferencesResult = { ...source, resolution: 'resolved', candidates: undefined, candidateCount: undefined,
    candidatesTruncated: undefined, fileIssues: undefined, fileIssuesOmitted: undefined,
    symbolLocation: { ...location, project: 'p'.repeat(1500) + '.csproj', file: 'f'.repeat(1500) + '.cs' } };
  router.findCodeReferences = async () => required;
  const overflow: any = await client.callTool({ name: 'wincode_find_references', arguments: { symbolName: 'Target', maxOutputChars: 2048 } });
  const failure = JSON.parse(overflow.content[0].text);
  assert.equal(overflow.isError, true); assert.ok(overflow.content[0].text.length <= 2048);
  assert.equal(failure.errorCode, 'OUTPUT_BUDGET_EXCEEDED'); assert.equal(failure.recoveryAction, 'increase_output_budget');
  assert.deepEqual(overflow.structuredContent, failure);
  const expanded: any = await client.callTool({ name: 'wincode_find_references', arguments: { symbolName: 'Target', maxOutputChars: 8000 } });
  assert.notEqual(expanded.isError, true); assert.ok(expanded.content[0].text.length <= 8000);
  const expandedBody = JSON.parse(expanded.content[0].text);
  assert.deepEqual(expandedBody.symbolLocation, required.symbolLocation);
  assert.deepEqual(expandedBody.outputOmissions, []); assert.equal(expandedBody.truncated, false);
}));

it('rejects object-valued symbol queries before admission or adapter execution', async () => fixture(async (client, router, admissions) => {
  let calls = 0;
  router.text.findSymbolsDetailed = async () => { calls++; return {} as any; };
  const result = await client.callTool({ name: 'wincode_find_code_symbol', arguments: { query: { wrong: 'type' } } });
  assert.equal(result.isError, true);
  assert.equal(admissions(), 0);
  assert.equal(calls, 0);
}));

const examples: Record<string, Record<string, unknown>> = {
  workspace_open: { path: 'example' }, wincode_workspace_open: { path: 'example' },
  wincode_list_directory: { path: '.', maxDepth: 1 }, wincode_hello_world: { greeting: 'hello' },
  wincode_analyze_workspace: { maxDepth: 2 }, wincode_prepare_context: { task: 'Inspect Target', scopeFiles: ['Target.ts'] },
  wincode_find_code_symbol: { query: 'Target', kind: 'class' }, wincode_find_references: { symbolName: 'Target', relativePath: 'Target.ts' },
  wincode_search_text: { query: 'Target', scopePaths: ['Target.ts'] }, wincode_file_outline: { file: 'Target.ts' },
  analyze_change_impact: { target: 'Target' }, wincode_analyze_change_impact: { target: 'Target' },
  wincode_diagnose_project: {}, wincode_plan_refactoring: { target: 'Target', goal: 'Improve reliability' },
  wincode_safe_move_to_trash: { filePath: 'Target.ts', reason: 'fixture' },
  wincode_ui_list_windows: { pid: 5 }, wincode_ui_inspect: { pid: 5, query: { name: 'Save' } },
  wincode_ui_click: { pid: 5, targetAutomationId: 'btnSave' },
  wincode_ui_type: { pid: 5, targetAutomationId: 'txtUser', inputText: 'fixture text', mode: 'setValue' },
  wincode_ui_set_expanded: { pid: 5, targetAutomationId: 'advanced', expanded: true },
  wincode_ui_review: { pid: 5, candidateFiles: ['View.xaml'], candidateCodeFiles: ['View.cs'], textQueries: ['Save'] },
};

// Independent expectations: equally shaped fixture responses must not conceal a miswired handler.
const expectedCalls: Record<string, { method: string; args: unknown[] }> = {
  workspace_open: { method: 'openWorkspace', args: ['example', { includeTree: undefined, maxOutputChars: undefined }, '<signal>'] },
  wincode_workspace_open: { method: 'openWorkspace', args: ['example', { includeTree: undefined, maxOutputChars: undefined }, '<signal>'] },
  wincode_list_directory: { method: 'listDirectory', args: [{ path: '.', maxDepth: 1 }, '<signal>'] },
  wincode_hello_world: { method: 'getRuntimeHealth', args: [] },
  wincode_analyze_workspace: { method: 'analyzeWorkspace', args: [2, '<signal>'] },
  wincode_prepare_context: { method: 'prepareContext', args: [{ task: 'Inspect Target', scopeFiles: ['Target.ts'] }, '<signal>'] },
  wincode_find_code_symbol: { method: 'findCodeSymbols', args: ['Target', 'class', '<signal>'] },
  wincode_search_text: { method: 'searchText', args: [{ query: 'Target', scopePaths: ['Target.ts'] }, '<signal>'] },
  wincode_file_outline: { method: 'fileOutline', args: [{ file: 'Target.ts' }, '<signal>'] },
  wincode_find_references: { method: 'findCodeReferences', args: ['Target', 'Target.ts', '<signal>', undefined, undefined] },
  analyze_change_impact: { method: 'analyzeChangeImpact', args: ['Target', '<signal>'] },
  wincode_analyze_change_impact: { method: 'analyzeChangeImpact', args: ['Target', '<signal>'] },
  wincode_diagnose_project: { method: 'diagnoseProject', args: ['<signal>'] },
  wincode_plan_refactoring: { method: 'planRefactoring', args: ['Target', 'Improve reliability', '<signal>'] },
  wincode_safe_move_to_trash: { method: 'moveToTrash', args: ['Target.ts', 'fixture', '<signal>'] },
  wincode_ui_list_windows: { method: 'listUiWindows', args: [{ pid: 5 }, '<signal>'] },
  wincode_ui_inspect: { method: 'inspectUi', args: [{ pid: 5, query: { name: 'Save' }, hwnd: undefined }, '<signal>'] },
  wincode_ui_click: { method: 'performUiAction', args: [{ pid: 5, targetAutomationId: 'btnSave', hwnd: undefined, action: 'click' }, '<signal>'] },
  wincode_ui_type: { method: 'performUiAction', args: [{ pid: 5, targetAutomationId: 'txtUser', inputText: 'fixture text', hwnd: undefined, action: 'setValue' }, '<signal>'] },
  wincode_ui_set_expanded: { method: 'performUiAction', args: [{ pid: 5, targetAutomationId: 'advanced', expanded: true, hwnd: undefined, action: 'setExpanded' }, '<signal>'] },
  wincode_ui_review: { method: 'reviewUi', args: [{ pid: 5, hwnd: undefined }, ['View.xaml'], '<signal>', ['Save'], ['View.cs']] },
};

it('calls all published tools and the hidden alias; unknown fields do not reach use cases', async () => fixture(async (client, router) => {
  await fs.writeFile(path.join(router.config.workspaceRoot, 'Target.ts'), 'export class Target {}');
  const prepared = await router.prepareContext(examples.wincode_prepare_context as any);
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const stub = (method: string, result: unknown) => {
    (router as any)[method] = async (...args: unknown[]) => { calls.push({ method, args }); return structuredClone(result); };
  };
  for (const method of ['openWorkspace', 'listDirectory', 'analyzeWorkspace', 'findCodeSymbols', 'diagnoseProject', 'planRefactoring', 'searchText', 'fileOutline'])
    stub(method, { success: true });
  stub('findCodeReferences', { symbolName: 'Target', source: 'local-text', totalReferences: 0, references: [],
    analysisCompleteness: 'degraded', limitations: [], queryComplete: true, truncated: false });
  stub('prepareContext', prepared);
  stub('moveToTrash', { success: true });
  stub('analyzeChangeImpact', { formattedReport: 'Fixture report' });
  stub('getRuntimeHealth', { status: 'ok', text: {}, repomix: {}, flaui: {} });
  stub('listUiWindows', { success: true, windows: [] });
  stub('inspectUi', { success: true });
  stub('reviewUi', { success: true });
  stub('performUiAction', { success: true });
  const published = (await client.listTools()).tools;
  assert.equal(published.length, 20);
  assert.ok(!published.some(tool => tool.name === 'wincode_workspace_open'));
  assert.deepEqual(new Set([...published.map(tool => tool.name), 'wincode_workspace_open']), new Set(Object.keys(examples)));
  const responses = new Map<string, unknown>();
  for (const [name, input] of Object.entries(examples)) {
    const args = name === 'workspace_open' || name === 'wincode_workspace_open' ? { ...input, path: router.config.workspaceRoot } : input;
    calls.length = 0;
    const baseline: any = await client.callTool({ name, arguments: args });
    assert.notEqual(baseline.isError, true, `${name}: ${JSON.stringify(baseline)}`);
    responses.set(name, baseline);
    assert.equal(calls.length, 1, name);
    // AbortSignal is transport-owned and differs for every call; normalize only that field.
    const comparable = (call: { method: string; args: unknown[] }) => ({ method: call.method,
      args: call.args.map(value => value instanceof AbortSignal ? '<signal>' : value) });
    const expected = structuredClone(expectedCalls[name]);
    if (name === 'workspace_open' || name === 'wincode_workspace_open') expected.args[0] = router.config.workspaceRoot;
    assert.deepEqual(comparable(calls[0]), expected, `${name} dispatch`);
    calls.length = 0;
    const extended: any = await client.callTool({ name, arguments: { ...args, futureOption: { enabled: true } } });
    assert.notEqual(extended.isError, true, `${name}: ${JSON.stringify(extended)}`);
    assert.equal(calls.length, 1, name);
    assert.deepEqual(comparable(calls[0]), expected, `${name} with extra fields`);
  }
  assert.deepEqual(responses.get('workspace_open'), responses.get('wincode_workspace_open'));
  assert.deepEqual(responses.get('analyze_change_impact'), responses.get('wincode_analyze_change_impact'));
}));

it('validates every declared top-level argument without coercion before admission', async () => fixture(async (client, router, admissions) => {
  let calls = 0;
  for (const method of ['openWorkspace', 'listDirectory', 'analyzeWorkspace', 'findCodeSymbols', 'findCodeReferences', 'diagnoseProject',
    'planRefactoring', 'prepareContext', 'moveToTrash', 'analyzeChangeImpact', 'getRuntimeHealth', 'listUiWindows', 'inspectUi', 'performUiAction', 'reviewUi'])
    (router as any)[method] = async () => { calls++; return {}; };
  const tools = (await client.listTools()).tools;
  const workspace = tools.find(tool => tool.name === 'workspace_open')!;
  for (const tool of [...tools, { ...workspace, name: 'wincode_workspace_open' }]) {
    for (const [key, definition] of Object.entries(tool.inputSchema.properties || {})) {
      const type = (definition as { type: string }).type;
      const wrong = ['integer', 'number'].includes(type) ? '5' : type === 'boolean' ? 'false' : type === 'array' ? {} : 42;
      const before = admissions();
      const result: any = await client.callTool({ name: tool.name, arguments: { ...examples[tool.name], [key]: wrong } });
      assert.equal(result.isError, true, `${tool.name}.${key} accepted ${JSON.stringify(wrong)}`);
      assert.equal(admissions(), before, `${tool.name}.${key} acquired a slot`);
      if (tool.name.startsWith('wincode_ui_')) assert.equal(JSON.parse(result.content[0].text).errorCode, 'INVALID_ARGUMENT');
    }
    for (const key of tool.inputSchema.required || []) {
      const args = { ...examples[tool.name] };
      delete args[key];
      const before = admissions();
      const result = await client.callTool({ name: tool.name, arguments: args });
      assert.equal(result.isError, true, `${tool.name} accepted missing ${key}`);
      assert.equal(admissions(), before);
    }
    // No-argument tools have no declared properties to corrupt, but still reject a non-object envelope.
    if (!Object.keys(tool.inputSchema.properties || {}).length) {
      const before = admissions();
      await assert.rejects(client.callTool({ name: tool.name, arguments: [] as any }));
      assert.equal(admissions(), before);
    }
  }
  assert.equal(calls, 0);
}));

it('rejects context and UI cross-field conflicts before request admission', async () => fixture(async (client, router, admissions) => {
  let calls = 0;
  router.prepareContext = async () => { calls++; throw new Error('must not execute'); };
  router.inspectUi = async () => { calls++; throw new Error('must not execute'); };
  const badContext = [
    { task: 'x', scopeFiles: ['A.cs'], focusAreas: ['src'] },
    { task: 'x', symbol: 'Save' },
    { task: 'x', scopeFiles: ['A.cs'], candidateFiles: ['B.cs'] },
    { task: 'x', lineRanges: [{ file: 'A.cs', startLine: 5, endLine: 4 }] },
    { task: 'x', lineRanges: [{ file: 'A.cs', startLine: 1, endLine: 2 }, { file: './A.cs', startLine: 3, endLine: 4 }] },
    { task: 'x', includeFullText: true, lineRanges: [{ file: 'A.cs', startLine: 1, endLine: 2 }] },
  ];
  for (const args of badContext) {
    const result = await client.callTool({ name: 'wincode_prepare_context', arguments: args });
    assert.equal(result.isError, true, JSON.stringify(args));
  }
  for (const args of [{ pid: 5, backgroundOnly: true }, { pid: 5, query: { maxSearchNodes: 5 } }, { hwnd: ' ' }]) {
    const result = await client.callTool({ name: 'wincode_ui_inspect', arguments: args });
    assert.equal(result.isError, true, JSON.stringify(args));
  }
  assert.equal(calls, 0);
  assert.equal(admissions(), 0);
}));

it('rejects blank required operation text before admission', async () => fixture(async (client, _router, admissions) => {
  for (const [name, key] of [['wincode_find_code_symbol', 'query'], ['wincode_find_references', 'symbolName'],
    ['analyze_change_impact', 'target'], ['wincode_analyze_change_impact', 'target'], ['wincode_plan_refactoring', 'target'],
    ['wincode_plan_refactoring', 'goal'], ['wincode_safe_move_to_trash', 'filePath']]) {
    for (const blank of ['', ' \t\n ']) {
      const result = await client.callTool({ name, arguments: { ...examples[name], [key]: blank } });
      assert.equal(result.isError, true, `${name}.${key}`);
    }
  }
  assert.equal(admissions(), 0);
}));

it('rejects declared enum, range and nested type violations before admission', async () => fixture(async (client, _router, admissions) => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['wincode_list_directory', { maxDepth: 6 }], ['workspace_open', { path: 'example', maxOutputChars: 2047 }],
    ['wincode_find_references', { symbolName: 'Target', maxOutputChars: 2047 }],
    ['wincode_find_references', { symbolName: 'Target', maxOutputChars: 32769 }],
    ['wincode_find_references', { symbolName: 'Target', maxOutputChars: 8000.5 }],
    ['wincode_prepare_context', { task: 'x', responseFormat: 'yaml' }], ['wincode_prepare_context', { task: 'x', maxTokens: 511 }],
    ['wincode_prepare_context', { task: 'x', lineRanges: [{ file: 'A.cs', startLine: '1', endLine: 3 }] }],
    ['wincode_ui_inspect', { pid: 5, capture: 'interactive' }], ['wincode_ui_inspect', { pid: 5, query: { name: 'Save', maxMatches: 21 } }],
    ['wincode_ui_inspect', { pid: 5, query: { name: 42 } }], ['wincode_ui_review', { pid: 5, candidateFiles: ['../View.xaml'] }],
  ];
  for (const [name, args] of cases) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true, `${name}: ${JSON.stringify(args)}`);
  }
  assert.equal(admissions(), 0);
}));

it('validates directory and trash lexical scope before admission while preserving trash errors', async () => fixture(async (client, router, admissions) => {
  let calls = 0;
  router.listDirectory = async () => { calls++; return {} as any; };
  router.moveToTrash = async () => { calls++; return { success: true, trashPath: '', message: '', outcome: 'completed' }; };
  for (const requested of ['../outside', 'src/../inside']) {
    const result = await client.callTool({ name: 'wincode_list_directory', arguments: { path: requested } });
    assert.equal(result.isError, true, requested);
  }
  for (const filePath of ['../outside.cs', 'C:outside.cs', path.resolve(router.config.workspaceRoot, 'Target.cs')]) {
    const result: any = await client.callTool({ name: 'wincode_safe_move_to_trash', arguments: { filePath } });
    assert.equal(result.isError, true, filePath);
    const body = JSON.parse(result.content[0].text);
    assert.equal(body.success, false);
    assert.equal(body.trashPath, '');
    assert.match(body.message, /Failed to move file to trash:/);
  }
  assert.equal(admissions(), 0);
  assert.equal(calls, 0);
  const legal = await client.callTool({ name: 'wincode_safe_move_to_trash', arguments: { filePath: 'nested/../Target.cs' } });
  assert.notEqual(legal.isError, true, 'existing in-workspace trash normalization stays valid');
  assert.equal(calls, 1);
}));

it('published schemas, hello hashes and validation keep the same instance snapshot', async () => fixture(async (client, router, admissions) => {
  router.getRuntimeHealth = async () => ({ status: 'ok', text: {}, repomix: {}, flaui: {} }) as any;
  const tools = (await client.listTools()).tools;
  const exported = WINCODE_TOOLS.find(tool => tool.name === 'wincode_find_code_symbol')!;
  const original = structuredClone(exported.inputSchema);
  try {
    exported.inputSchema.properties!.query = { type: 'number' };
    const hello: any = await client.callTool({ name: 'wincode_hello_world', arguments: { toolName: 'wincode_find_code_symbol' } });
    const data = JSON.parse(hello.content[0].text);
    assert.equal(data.toolContract.schemaHash, toolsContractHash(tools));
    assert.deepEqual(data.toolContract.tool.inputSchema, tools.find(tool => tool.name === 'wincode_find_code_symbol')!.inputSchema);
    const before = admissions();
    const bad = await client.callTool({ name: 'wincode_find_code_symbol', arguments: { query: 42 } });
    assert.equal(bad.isError, true);
    assert.equal(admissions(), before);
  } finally { exported.inputSchema = original; }
}));

it('ignores unknown UI query properties without weakening the required known condition', async () => fixture(async (client, router, admissions) => {
  let captured: unknown;
  router.inspectUi = async input => { captured = input; return { success: true } as any; };
  const good = await client.callTool({ name: 'wincode_ui_inspect', arguments: { pid: 5, query: { name: 'Save', futureFlag: true }, futureOption: true } });
  assert.notEqual(good.isError, true);
  assert.deepEqual((captured as any).query, { name: 'Save' });
  assert.equal((captured as any).futureOption, undefined);
  const before = admissions();
  const bad = await client.callTool({ name: 'wincode_ui_inspect', arguments: { pid: 5, query: { futureFlag: true } } });
  assert.equal(bad.isError, true);
  assert.equal(admissions(), before);
}));

it('returns unknown tools as protocol errors before admission and keeps the connection usable', async () => fixture(async (client, router, admissions) => {
  await assert.rejects(client.callTool({ name: 'missing_tool', arguments: {} }), (error: any) => error.code === -32602);
  assert.equal(admissions(), 0);
  router.findCodeSymbols = async () => ({ symbols: [], queryComplete: true }) as any;
  const result = await client.callTool({ name: 'wincode_find_code_symbol', arguments: { query: 'Known' } });
  assert.notEqual(result.isError, true);
}));

it('returns impact evidence once for both canonical name and alias', async () => fixture(async (client, router) => {
  const impact = { target: 'Same', references: [{ file: 'Use.cs', line: 5 }], risk: 'UNKNOWN', formattedReport: 'REPORT_ONCE' };
  router.analyzeChangeImpact = async () => impact as any;
  for (const name of ['analyze_change_impact', 'wincode_analyze_change_impact']) {
    const result: any = await client.callTool({ name, arguments: { target: 'Same' } });
    assert.equal(result.content.length, 1);
    assert.deepEqual(JSON.parse(result.content[0].text), impact);
    assert.equal(result.content[0].text.split('REPORT_ONCE').length, 2);
  }
}));

it('parseCapabilities deduplicates valid values and rejects empty or unknown flags', () => {
  assert.deepEqual(parseCapabilities('code'), ['code']);
  assert.deepEqual(parseCapabilities(' code , ui , code '), ['code', 'ui']);
  assert.deepEqual(parseCapabilities('trash,code,ui'), ['trash', 'code', 'ui']);
  for (const bad of [undefined, '', '   ', 'code,', ',ui', 'unknown', 'code,bogus']) {
    assert.throws(() => parseCapabilities(bad), /--caps/);
  }
});

it('explicit --caps=code hides UI/trash tools and redundant alias while keeping alias resolution and schemaHash accurate', async () => {
  const fullRegistry = new ToolRegistry(false);
  const codeRegistry = new ToolRegistry(false, false, false, false, ['code']);
  assert.notEqual(codeRegistry.schemaHash, fullRegistry.schemaHash);
  assert.ok(codeRegistry.resolve('wincode_analyze_change_impact'), 'compat alias must still resolve when code is enabled');
  assert.equal(codeRegistry.resolve('wincode_ui_inspect'), undefined);
  assert.equal(codeRegistry.resolve('wincode_safe_move_to_trash'), undefined);

  await fixture(async (client, router) => {
    router.getRuntimeHealth = async () => ({ status: 'ok', text: {}, repomix: {}, flaui: {} }) as any;
    router.analyzeChangeImpact = async () => ({ target: 'Same', risk: 'UNKNOWN' }) as any;
    const tools = (await client.listTools()).tools;
    const names = tools.map(tool => tool.name);
    assert.ok(names.includes('workspace_open'));
    assert.ok(names.includes('wincode_hello_world'));
    assert.ok(names.includes('wincode_diagnose_project'));
    assert.ok(names.includes('wincode_search_text'));
    assert.ok(names.includes('analyze_change_impact'));
    assert.ok(!names.includes('wincode_analyze_change_impact'), 'explicit --caps omits redundant listed alias');
    assert.ok(!names.some(name => name.startsWith('wincode_ui_')), 'code-only caps must hide UI tools');
    assert.ok(!names.includes('wincode_safe_move_to_trash'), 'code-only caps must hide trash tool');

    const hello: any = await client.callTool({ name: 'wincode_hello_world', arguments: {} });
    const helloData = JSON.parse(hello.content[0].text);
    assert.equal(helloData.toolContract.schemaHash, toolsContractHash(tools));
    assert.equal(helloData.toolContract.toolCount, tools.length);

    const aliasRes: any = await client.callTool({ name: 'wincode_analyze_change_impact', arguments: { target: 'Same' } });
    assert.notEqual(aliasRes.isError, true);
    assert.equal(JSON.parse(aliasRes.content[0].text).target, 'Same');

    await assert.rejects(client.callTool({ name: 'wincode_ui_inspect', arguments: { pid: 1 } }),
      (error: any) => error.code === -32602 && /Unknown tool: wincode_ui_inspect/.test(error.message));
    await assert.rejects(client.callTool({ name: 'wincode_safe_move_to_trash', arguments: { filePath: 'a.ts' } }),
      (error: any) => error.code === -32602 && /Unknown tool: wincode_safe_move_to_trash/.test(error.message));
  }, ['code']);
});
