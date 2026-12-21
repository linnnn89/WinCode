import { it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ImpactAnalyzer } from '../src/CompositeTools/ImpactAnalyzer.js';
import { referenceResponse } from '../src/Gateway/ReferenceResponse.js';
import { RoslynAdapter } from '../src/Adapters/RoslynAdapter.js';
import { WINCODE_VERSION, getDefaultConfig } from '../src/Core/Config.js';
import { ResourceManager } from '../src/Core/ResourceManager.js';
import { CodeQueryError } from '../src/Core/CodeQueries.js';
import { ToolRouter } from '../src/Core/ToolRouter.js';
import type { FindReferencesResult } from '../src/Core/CodeQueries.js';

const roslynSymbols = {
  findSymbolsDetailed: async () => ({
    query: 'Save', symbols: [{ name: 'Save', kind: 'method', file: 'src/OrderService.cs', line: 42, containerName: 'OrderService' }],
    source: 'roslyn', queryComplete: true, truncated: false, uniqueTypeMatch: true, typeMatchCount: 1, limitations: [],
  }),
};

function roslynReferences(withCallers: boolean): any {
  const references = [
    { symbolName: 'Save', project: 'App.csproj', file: 'src/OrderController.cs', line: 88, column: 9, preview: 'service.Save();', referenceKind: 'call', callerId: 0 },
    { symbolName: 'Save', project: 'App.csproj', file: 'src/OrderController.cs', line: 91, column: 9, preview: 'service.Save();', referenceKind: 'call', callerId: 0 },
    { symbolName: 'Save', project: 'App.csproj', file: 'tests/OrderServiceTests.cs', line: 23, column: 9, preview: 'service.Save();', referenceKind: 'call', callerId: 1 },
    { symbolName: 'Save', project: 'App.csproj', file: 'tests/OrderLegacyTests.cs', line: 9, column: 5, preview: 'service.Save();' },
    { symbolName: 'Save', project: 'App.csproj', file: 'src/Contest.cs', line: 2, column: 5, preview: 'service.Save();' },
  ];
  return {
    symbolName: 'Save', references, source: 'roslyn', totalReferences: 5, queryComplete: true, truncated: false, limitations: [],
    ...(withCallers ? { callers: [
      { id: 0, name: 'Submit', kind: 'method', file: 'src/OrderController.cs', line: 88, column: 5, signature: 'void Submit()', containerName: 'OrderController', referenceCount: 2, isTest: false },
      { id: 1, name: 'Save_Rejects_Invalid', kind: 'method', file: 'tests/OrderServiceTests.cs', line: 23, column: 6, signature: 'void Save_Rejects_Invalid()', containerName: 'OrderServiceTests', referenceCount: 1, isTest: true },
    ] } : {}),
  };
}

it('ImpactAnalyzer reports semantic callers and affected tests without changing risk or confidence', async () => {
  const calls: unknown[][] = [];
  const withCallers: any = {
    ...roslynSymbols,
    findImpactReferencesDetailed: async (...args: unknown[]) => { calls.push(args); return roslynReferences(true); },
  };
  const withoutCallers: any = { ...roslynSymbols, findReferencesDetailed: async () => roslynReferences(false) };
  const enriched = await new ImpactAnalyzer(withCallers).analyzeImpact('Save');
  const plain = await new ImpactAnalyzer(withoutCallers).analyzeImpact('Save');

  assert.deepEqual(calls[0], ['Save', 'src/OrderService.cs', undefined], 'ImpactAnalyzer must prefer the caller-attribution capability');
  assert.equal(enriched.riskLevel, plain.riskLevel);
  assert.equal(enriched.confidence, plain.confidence);
  assert.equal(enriched.riskReason, plain.riskReason);

  assert.deepEqual(enriched.callers, [
    { name: 'Submit', kind: 'method', file: 'src/OrderController.cs', line: 88, column: 5, containerName: 'OrderController', signature: 'void Submit()', references: 2, isTest: false, referenceKinds: ['call'] },
    { name: 'Save_Rejects_Invalid', kind: 'method', file: 'tests/OrderServiceTests.cs', line: 23, column: 6, containerName: 'OrderServiceTests', signature: 'void Save_Rejects_Invalid()', references: 1, isTest: true, referenceKinds: ['call'] },
  ]);
  assert.deepEqual(enriched.affectedTests, [
    { file: 'tests/OrderLegacyTests.cs', line: 9, references: 1, detectedBy: 'path' },
    { name: 'Save_Rejects_Invalid', kind: 'method', file: 'tests/OrderServiceTests.cs', line: 23, references: 1, detectedBy: 'semantic-caller' },
  ]);
  assert.deepEqual(plain.callers, []);
  assert.ok(enriched.formattedReport.includes('Callers:\n- OrderController.Submit (method, src/OrderController.cs:88, 2 reference(s))'));
  assert.ok(enriched.formattedReport.includes('Affected tests:'));
  assert.ok(enriched.formattedReport.includes('- tests/OrderServiceTests.cs::Save_Rejects_Invalid (1 reference(s), detected by semantic-caller)'));
  assert.ok(enriched.recommendations.some(rec => rec.startsWith('Run affected tests first:') && rec.includes('tests/OrderServiceTests.cs::Save_Rejects_Invalid')));
});

it('ImpactAnalyzer falls back to conservative path naming when callers are unavailable', async () => {
  const queries: any = {
    findSymbolsDetailed: async () => ({
      query: 'save', symbols: [{ name: 'save', kind: 'function', file: 'src/Order.ts', line: 1 }],
      source: 'local-text', queryComplete: true, truncated: false, uniqueTypeMatch: true, typeMatchCount: 1, limitations: [],
    }),
    findReferencesDetailed: async () => ({
      symbolName: 'save', source: 'local-text', totalReferences: 5, queryComplete: true, truncated: false, limitations: [],
      references: [
        { symbolName: 'save', file: 'tests/order.test.ts', line: 4, preview: 'save()' },
        { symbolName: 'save', file: 'tests/order.test.ts', line: 8, preview: 'save()' },
        { symbolName: 'save', file: 'spec/order.spec.ts', line: 2, preview: 'save()' },
        { symbolName: 'save', file: 'src/Contest.ts', line: 3, preview: 'save()' },
        { symbolName: 'save', file: 'src/testimony.ts', line: 5, preview: 'save()' },
      ],
    }),
  };
  const impact = await new ImpactAnalyzer(queries).analyzeImpact('save');
  assert.deepEqual(impact.callers, []);
  assert.deepEqual(impact.affectedTests, [
    { file: 'tests/order.test.ts', line: 4, references: 2, detectedBy: 'path' },
    { file: 'spec/order.spec.ts', line: 2, references: 1, detectedBy: 'path' },
  ]);
  // Path-only matches never upgrade the provider's degraded confidence.
  assert.equal(impact.confidence, 'MEDIUM');
  assert.ok(impact.recommendations.some(rec => rec.startsWith('Run affected tests first: tests/order.test.ts, spec/order.spec.ts')));
});

it('ImpactAnalyzer does not report the same test file twice when semantic and path detection overlap', async () => {
  const queries: any = {
    ...roslynSymbols,
    findImpactReferencesDetailed: async () => ({
      symbolName: 'Save', source: 'roslyn', totalReferences: 3, queryComplete: true, truncated: false, limitations: [],
      callers: [
        { id: 0, name: 'Save_Rejects_Invalid', kind: 'method', file: 'tests/OrderServiceTests.cs', line: 23, column: 6, referenceCount: 1, isTest: true },
      ],
      references: [
        // 已归属的测试方法引用 + 同文件无法归属的引用（如 doc-comment cref），同文件不得重复报告。
        { symbolName: 'Save', project: 'App.csproj', file: 'tests/OrderServiceTests.cs', line: 23, column: 9, preview: 'service.Save();', referenceKind: 'call', callerId: 0 },
        { symbolName: 'Save', project: 'App.csproj', file: 'tests/OrderServiceTests.cs', line: 4, column: 30, preview: '/// <see cref="OrderService.Save"/>', referenceKind: 'reference' },
        { symbolName: 'Save', project: 'App.csproj', file: 'tests/OrderLegacyTests.cs', line: 9, column: 5, preview: 'service.Save();' },
      ],
    }),
  };
  const impact = await new ImpactAnalyzer(queries).analyzeImpact('Save');
  assert.deepEqual(impact.affectedTests, [
    { file: 'tests/OrderLegacyTests.cs', line: 9, references: 1, detectedBy: 'path' },
    { name: 'Save_Rejects_Invalid', kind: 'method', file: 'tests/OrderServiceTests.cs', line: 23, references: 1, detectedBy: 'semantic-caller' },
  ]);
  assert.equal(impact.affectedTests.filter(test => test.file === 'tests/OrderServiceTests.cs').length, 1);
});

it('ToolRouter rejects invalid includeCallers usage before querying providers', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wincode-router-args-'));
  const config = getDefaultConfig(root);
  config.adapters.flaui.enabled = false; config.adapters.repomix.useCli = false;
  const router = new ToolRouter(config);
  const location = { snapshotId: 'a'.repeat(32), project: 'App.csproj', file: 'Probe.cs', position: 24 };
  try {
    const rejects = (error: unknown, code: string) => error instanceof CodeQueryError && error.errorCode === code;
    assert.throws(() => router.findCodeReferences('Save', undefined, undefined, undefined, undefined, 'yes' as any),
      (error: unknown) => rejects(error, 'INVALID_ARGUMENT'), 'non-boolean includeCallers');
    assert.throws(() => router.findCodeReferences('Save', undefined, undefined, undefined, undefined, true),
      (error: unknown) => rejects(error, 'INVALID_ARGUMENT'), 'includeCallers without symbolLocation');
    assert.throws(() => router.findCodeReferences('Save', undefined, undefined, undefined, 10),
      (error: unknown) => rejects(error, 'INVALID_ARGUMENT'), 'limit without symbolLocation');
    assert.throws(() => router.findCodeReferences('Save', undefined, undefined, location, undefined, true),
      (error: unknown) => rejects(error, 'UNSUPPORTED_SYMBOL_LOCATION'), 'symbolLocation without a configured Roslyn provider');
  } finally {
    await router.dispose().catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('reference output trimming keeps caller identities and counts consistent with returned references', () => {
  const source: FindReferencesResult = {
    symbolName: 'Save', source: 'roslyn', totalReferences: 12, resolution: 'resolved', analysisCompleteness: 'incomplete',
    queryComplete: false, truncated: false, limitations: [],
    references: Array.from({ length: 12 }, (_, index) => ({
      symbolName: 'Save', file: 'src/Consumers.cs', line: index + 2, column: 9, start: index * 20, length: 4,
      preview: 'service.Save();', project: 'App.csproj', referenceKind: 'call' as const, callerId: index % 3,
    })),
    callers: [
      { id: 0, name: 'Run', kind: 'method', file: 'src/Consumers.cs', line: 2, column: 5, referenceCount: 4, isTest: false },
      { id: 1, name: 'Handle', kind: 'method', file: 'src/Consumers.cs', line: 6, column: 5, referenceCount: 4, isTest: false },
      { id: 2, name: 'Saves', kind: 'method', file: 'tests/ConsumersTests.cs', line: 10, column: 5, referenceCount: 4, isTest: true },
    ],
  };
  const original = structuredClone(source);
  const response = referenceResponse(source, 2048);
  const text = response.content[0]!.type === 'text' ? response.content[0]!.text : '';
  const body = JSON.parse(text);
  assert.ok(text.length <= 2048);
  assert.ok(body.returnedReferences > 0 && body.returnedReferences < 12);
  assert.ok(body.outputOmissions.includes('references'));
  const counts = new Map<number, number>();
  for (const reference of body.references) counts.set(reference.callerId, (counts.get(reference.callerId) ?? 0) + 1);
  assert.deepEqual(body.callers.map((caller: any) => caller.id).sort(), [...counts.keys()].sort());
  for (const caller of body.callers) assert.equal(caller.referenceCount, counts.get(caller.id));
  assert.deepEqual(source, original, 'formatting must not mutate query evidence');
});

it('RoslynAdapter validates includeCallers replies and rejects inconsistent caller counts', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wincode-callers-'));
  const snapshot = 'a'.repeat(32);
  const resources = new ResourceManager();
  try {
    await fs.mkdir(path.join(root, 'tests'));
    await fs.writeFile(path.join(root, 'App.csproj'), '<Project />');
    await fs.writeFile(path.join(root, 'Probe.cs'), 'class Consumer { void Run() { Api.Save(); } }\n');
    await fs.writeFile(path.join(root, 'tests/ProbeTests.cs'), 'class ConsumerTests { void Saves() { Api.Save(); } }\n');
    const host = path.join(root, 'host.cjs');
    const ready = { id: null, type: 'ready', success: true, protocolVersion: 2, snapshot, configuration: 'Debug', framework: 'net10.0',
      processTreeGuard: true, hostIdentity: { version: WINCODE_VERSION, configuration: 'Release', protocolVersion: 2 },
      inputPolicy: { version: 2, additionalInputs: [] } };
    const freshness = { status: 'checked', scope: 'workspace', fingerprint: 'A'.repeat(64), files: 2, bytes: 64, externalCustomInputsVerified: false };
    const base = { success: true, snapshot, symbol: 'Api.Save', queryComplete: false, truncated: false, totalReferences: 2,
      loadDiagnostics: [], compilationErrors: [], excludedAnalyzers: 0,
      diagnosticSummary: { compilationErrorCount: 0, loadDiagnosticCount: 0, codesOmitted: 0, projectsOmitted: 0, byCode: [], byProject: [] },
      scope: 'loaded-solution-snapshot', diskFreshnessVerified: false, freshness, queryMs: 1, workingSetBytes: 1024 };
    await fs.writeFile(host, `
const readline = require('node:readline');
console.log(${JSON.stringify(JSON.stringify(ready))});
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const r = JSON.parse(line);
  if (r.operation === 'shutdown') { console.log(JSON.stringify({ id: r.id, success: true })); process.exit(0); }
  if (r.operation === 'symbols') {
    console.log(JSON.stringify({ ...${JSON.stringify(base)}, id: r.id, query: r.query, totalFound: 1, truncated: false,
      symbols: [{ name: 'Run', kind: 'method', file: 'Probe.cs', line: 1, column: 24, signature: 'void Run()', containerName: 'Consumer', location: { snapshotId: '${snapshot}', project: 'App.csproj', file: 'Probe.cs', position: 24 } }] }));
    return;
  }
  if (r.operation !== 'references') return;
  const callers = [
    { id: 0, name: 'Run', kind: 'method', file: 'Probe.cs', line: 1, column: 24, signature: 'void Run()', containerName: 'Consumer', referenceCount: 1, isTest: false },
    { id: 1, name: 'Saves', kind: 'method', file: 'tests/ProbeTests.cs', line: 1, column: 28, signature: 'void Saves()', containerName: 'ConsumerTests', referenceCount: 1, isTest: true },
  ];
  const references = [
    { project: 'App.csproj', file: 'Probe.cs', start: 34, length: 4, line: 1, column: 35, preview: 'Api.Save();', referenceKind: 'call', callerId: 0 },
    { project: 'App.csproj', file: 'tests/ProbeTests.cs', start: 38, length: 4, line: 1, column: 39, preview: 'Api.Save();', referenceKind: 'call', callerId: 1 },
  ];
  if (r.symbolName === 'Broken') callers[0].referenceCount = 2;
  if (r.symbolName === 'BadCaller') callers[0].file = 42;
  if (r.symbolName === 'BadKind') references[0].referenceKind = 'runtime-dispatch';
  if (r.symbolName === 'NullCaller') { references[0].callerId = null; callers.splice(0, 1); }
  console.log(JSON.stringify({ ...${JSON.stringify(base)}, id: r.id, ...(r.includeCallers === true ? { references, callers } : { references: references.map(({ referenceKind, callerId, ...rest }) => rest) }) }));
});
`);
    const config = getDefaultConfig(root);
    config.adapters.flaui.enabled = false; config.adapters.repomix.useCli = false;
    config.adapters.roslyn = { enabled: true, allowProjectEvaluation: true, project: 'App.csproj', configuration: 'Debug',
      targetFramework: 'net10.0', dotnetPath: process.execPath, hostPath: host };
    const adapter = new RoslynAdapter(config, resources, () => []);
    const found = await adapter.findSymbolsDetailed('Run');
    assert.equal(found.symbols[0]?.location?.snapshotId, snapshot);
    const location = { snapshotId: snapshot, project: 'App.csproj', file: 'Probe.cs', position: 34 };
    const result = await adapter.findReferencesDetailed('Save', 'Probe.cs', undefined, location, 100, false, true);
    assert.deepEqual(result.callers, [
      { id: 0, name: 'Run', kind: 'method', file: 'Probe.cs', line: 1, column: 24, signature: 'void Run()', containerName: 'Consumer', referenceCount: 1, isTest: false },
      { id: 1, name: 'Saves', kind: 'method', file: 'tests/ProbeTests.cs', line: 1, column: 28, signature: 'void Saves()', containerName: 'ConsumerTests', referenceCount: 1, isTest: true },
    ]);
    assert.deepEqual(result.references.map(reference => [reference.referenceKind, reference.callerId]), [['call', 0], ['call', 1]]);
    const plain = await adapter.findReferencesDetailed('Save', 'Probe.cs', undefined, location, 100, false, false);
    assert.equal(plain.callers, undefined);
    assert.equal(plain.references[0].referenceKind, undefined);
    // Host 的 callerId: null 必须归一为缺省字段，不能变成统计里的 "null" 键。
    const nullCaller = await adapter.findReferencesDetailed('NullCaller', 'Probe.cs', undefined, location, 100, false, true);
    assert.equal('callerId' in nullCaller.references[0]!, false);
    assert.equal(nullCaller.references[0]!.referenceKind, 'call');
    assert.deepEqual(nullCaller.references.map(reference => reference.callerId), [undefined, 1]);
    assert.deepEqual(nullCaller.callers?.map(caller => caller.id), [1]);
    // The owned-process reaper waits on an unref'd timer; keep a referenced timer alive while the Host is killed.
    let timer: NodeJS.Timeout | undefined;
    for (const symbolName of ['Broken', 'BadCaller', 'BadKind']) {
      // A protocol error invalidates the cached snapshot; re-resolve before probing the next malformed reply.
      await adapter.findSymbolsDetailed('Run');
      const outcome = await Promise.race([
        adapter.findReferencesDetailed(symbolName, 'Probe.cs', undefined, location, 100, false, true)
          .then(() => ({ error: undefined as unknown }), (error: unknown) => ({ error })),
        new Promise<{ error: unknown }>(resolve => { timer = setTimeout(() => resolve({ error: new Error('timeout') }), 5000); }),
      ]);
      clearTimeout(timer);
      assert.ok(outcome.error instanceof CodeQueryError && outcome.error.errorCode === 'HOST_PROTOCOL_ERROR', `expected protocol error for ${symbolName}, got ${(outcome.error as any)?.errorCode ?? String(outcome.error)}`);
    }
  } finally {
    await resources.dispose().catch(() => {});
    assert.ok(path.relative(os.tmpdir(), root).startsWith('wincode-callers-'));
    await fs.rm(root, { recursive: true, force: true });
  }
});
