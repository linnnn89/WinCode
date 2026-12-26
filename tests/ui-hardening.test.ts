import { it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FlaUiAdapter } from '../src/Adapters/FlaUiAdapter.js';
import { getDefaultConfig } from '../src/Core/Config.js';
import type { UiInspectResult, UiNode } from '../src/Core/UiContracts.js';
import { ToolRouter } from '../src/Core/ToolRouter.js';
import { WinCodeMcpServer } from '../src/Gateway/McpServer.js';
import { uiResponse } from '../src/Gateway/UiResponse.js';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/client';

it('UIA initialization validates files without launching a probe; concurrent first diagnostics share the observation', async () => {
  const adapter = new FlaUiAdapter(getDefaultConfig(process.cwd()));
  let calls = 0;
  (adapter as any).resolveHostCommand = () => ({ command: process.execPath, args: [] });
  (adapter as any).executeHost = async () => {
    calls++;
    await new Promise(resolve => setTimeout(resolve, 20));
    return { success: true, status: 'healthy', hostIdentity: { version: 'fixture', configuration: 'Release' } };
  };
  try {
    await Promise.all([adapter.initialize(), adapter.initialize()]);
    assert.equal(calls, 0);
    assert.deepEqual(adapter.getKnownHealth(), { observedAt: null, health: null });
    const results = await Promise.all([adapter.checkHealth(), adapter.checkHealth()]);
    assert.equal(calls, 1);
    assert.ok(results.every(result => result.available));
  } finally { await adapter.dispose(); }
});

it('missing UIA files are reported at initialization and the first use can recover after files return', async () => {
  const adapter = new FlaUiAdapter(getDefaultConfig(process.cwd()));
  let calls = 0;
  (adapter as any).resolveHostCommand = () => null;
  try {
    await adapter.initialize();
    assert.equal(adapter.getKnownHealth().health?.available, false);
    assert.equal((await adapter.inspect({ pid: 1 })).errorCode, 'HOST_UNAVAILABLE');
    (adapter as any).executeHost = async () => { calls++; return { success: true, hostIdentity: { version: 'fixture' } }; };
    assert.equal((await adapter.inspect({ pid: 1 })).success, true);
    assert.equal(calls, 1, 'First use must execute only the requested operation');
    assert.equal(adapter.getKnownHealth().health?.available, true);
    assert.ok(adapter.getKnownHealth().health?.lastError, 'Successful use must preserve the earlier failure observation');
  } finally { await adapter.dispose(); }
});

it('a failed first UI operation preserves unknown health and remains visible in runtime errors', async () => {
  const router = new ToolRouter(getDefaultConfig(process.cwd()));
  (router.flaui as any).executeHost = async () => ({ success: false, errorCode: 'TIMEOUT', errorMessage: 'fixture timeout' });
  try {
    await router.flaui.inspect({ pid: 1 });
    const health = await router.getRuntimeHealth();
    assert.equal(health.healthObservation.flaui.state, 'unknown');
    assert.equal(health.flaui.available, null);
    assert.equal(health.lastAdapterError?.provider, 'flaui');
    assert.equal(health.lastAdapterError?.reason, 'timeout');
  } finally { await router.dispose(); }
});

it('helper pipe preserves Chinese characters split across UTF-8 chunks', async () => {
  const adapter = new FlaUiAdapter(getDefaultConfig(process.cwd()));
  const code = `process.stdin.resume(); process.stdin.on('end', () => {
    const bytes = Buffer.from(JSON.stringify({protocolVersion:'1.0', success:true, errorMessage:'中文'}));
    const split = bytes.indexOf(Buffer.from('中')) + 1;
    process.stdout.write(bytes.subarray(0,split));
    setTimeout(() => process.stdout.write(bytes.subarray(split)), 40);
  });`;
  (adapter as any).resolveHostCommand = () => ({ command: process.execPath, args: ['-e', code] });
  try {
    const result = await (adapter as any).executeHost({ requestId: 'split', action: 'inspect' }, 3000);
    assert.equal(result.success, true);
    assert.equal(result.errorMessage, '中文');
    assert.equal(adapter.isRunning, false);
  } finally { await adapter.dispose(); }
});

it('flooding helper is rejected at the transport budget and reaped', async () => {
  const adapter = new FlaUiAdapter(getDefaultConfig(process.cwd()));
  const code = `process.stdin.resume(); process.stdin.on('end', () => {
    setInterval(() => process.stdout.write(Buffer.alloc(65536, 120)), 1);
  });`;
  (adapter as any).resolveHostCommand = () => ({ command: process.execPath, args: ['-e', code] });
  try {
    const result = await (adapter as any).executeHost({ requestId: 'flood', action: 'inspect' }, 5000);
    assert.equal(result.errorCode, 'PAYLOAD_TOO_LARGE');
    assert.equal(adapter.isRunning, false);
  } finally { await adapter.dispose(); }
});

it('inspect deadline includes time waiting behind another request', async () => {
  const adapter = new FlaUiAdapter(getDefaultConfig(process.cwd()));
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(r => { entered = r; });
  let calls = 0;
  (adapter as any).executeHost = async () => {
    calls++; entered();
    await new Promise<void>(r => { release = r; });
    return { success: true };
  };
  const first = adapter.inspect({ pid: 1, timeoutMs: 2000 });
  await started;
  try {
    const result = await adapter.inspect({ pid: 1, timeoutMs: 30 });
    assert.equal(result.errorCode, 'TIMEOUT');
    assert.equal(calls, 1, 'Timed-out queue entry must not execute');
  } finally { release(); await first; }
});

it('unconfirmed previous process blocks both inspection and health helper launches', async () => {
  const adapter = new FlaUiAdapter(getDefaultConfig(process.cwd()));
  (adapter as any).activeProcess = { pid: 123 };
  const res = await adapter.inspect({ pid: 1 });
  assert.equal(res.errorCode, 'BUSY');
  assert.equal(adapter.isRunning, true);
  const health = await adapter.checkHealth();
  assert.equal(health.available, false);
  assert.equal(adapter.isRunning, true);
});

it('final MCP text budget includes response metadata and uses UTF-8 bytes', async () => {
  const router = new ToolRouter(getDefaultConfig(process.cwd()));
  const server = new WinCodeMcpServer(router);
  const client = new Client({ name: 'budget-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await (server as any).server.connect(b);
  await client.connect(a);
  router.inspectUi = async () => ({
    schemaVersion: '1.0', protocolVersion: '1.0', requestId: 'test', success: true,
    errorMessage: '汉'.repeat(50000), screenshotPngBase64: 'AAAA',
  });
  try {
    const result = await client.callTool({ name: 'wincode_ui_inspect', arguments: { pid: 1 } });
    const content = result.content as Array<{ type: string; text?: string }>;
    assert.equal(result.isError, true);
    assert.equal(content.length, 1, 'Do not retain an image whose evidence was dropped');
    assert.ok(Buffer.byteLength(content[0].text!, 'utf8') <= 128 * 1024);
    assert.equal(JSON.parse(content[0].text!).errorCode, 'PAYLOAD_TOO_LARGE');
  } finally { await client.close(); await server.stop(); }
});

it('caches inspectionVersion by binary identity to skip redundant scopePath health spawns and re-probes on change', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wincode-ver-cache-'));
  const fakeHost = path.join(dir, 'host.exe');
  await fs.writeFile(fakeHost, 'v5-binary');
  const adapter = new FlaUiAdapter(getDefaultConfig(process.cwd()));
  const dispatched: string[] = [];
  let hostVersion = 5;
  (adapter as any).resolveHostCommand = () => ({ command: fakeHost, args: [] });
  (adapter as any).executeHost = async (req: any) => {
    dispatched.push(req.action ?? 'inspect');
    return { schemaVersion: '1.0', protocolVersion: '1.0', requestId: req.requestId,
      success: true, status: 'healthy', inspectionVersion: hostVersion };
  };
  const scopePath = [{ name: 'Speech', controlType: 'Group' }];
  try {
    // Any successful response populates the binary-identity version cache.
    const inspected = await adapter.inspect({ pid: 1 });
    assert.equal(inspected.success, true);
    assert.deepEqual(dispatched, ['inspect']);

    // Same binary identity skips the extra health spawn before scoped setExpanded.
    const expanded = await adapter.performUiAction({ pid: 1, action: 'setExpanded', targetName: 'Inner', expanded: true, scopePath });
    assert.equal(expanded.success, true);
    assert.deepEqual(dispatched, ['inspect', 'setExpanded']);

    // Replacing the binary (different size/mtime) forces re-probe and rejects an older host.
    hostVersion = 4;
    await fs.writeFile(fakeHost, 'v4-older-binary-with-different-size');
    const refused = await adapter.performUiAction({ pid: 1, action: 'setExpanded', targetName: 'Inner', expanded: true, scopePath });
    assert.equal(refused.success, false);
    assert.equal(refused.errorCode, 'VERSION_MISMATCH');
    assert.deepEqual(dispatched, ['inspect', 'setExpanded', 'health']);

    // Unstatable binary never hits cache and must re-probe.
    await fs.unlink(fakeHost);
    const unstatable = await adapter.performUiAction({ pid: 1, action: 'setExpanded', targetName: 'Inner', expanded: true, scopePath });
    assert.equal(unstatable.errorCode, 'VERSION_MISMATCH');
    assert.deepEqual(dispatched, ['inspect', 'setExpanded', 'health', 'health']);
  } finally {
    await adapter.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it('merges adapter wall and spawn/IPC timings with host stage timings', async () => {
  const adapter = new FlaUiAdapter(getDefaultConfig(process.cwd()));
  const code = `process.stdin.resume(); process.stdin.on('end', () => {
    console.log(JSON.stringify({
      schemaVersion: '1.0', protocolVersion: '1.0', requestId: 't1', success: true, inspectionVersion: 5,
      timings: { windowResolveMs: 4, scopeAndSearchMs: 2, treeReadMs: 7, captureMs: 0, hostTotalMs: 15 }
    }));
  });`;
  (adapter as any).resolveHostCommand = () => ({ command: process.execPath, args: ['-e', code] });
  try {
    const result = await adapter.inspect({ pid: 1 });
    assert.equal(result.success, true);
    assert.equal(result.timings?.windowResolveMs, 4);
    assert.equal(result.timings?.scopeAndSearchMs, 2);
    assert.equal(result.timings?.treeReadMs, 7);
    assert.equal(result.timings?.captureMs, 0);
    assert.equal(result.timings?.hostTotalMs, 15);
    assert.equal(typeof result.timings?.adapterWallMs, 'number');
    assert.equal(typeof result.timings?.spawnAndIpcMs, 'number');
    assert.ok(result.timings!.adapterWallMs! >= 0);
    assert.ok(result.timings!.spawnAndIpcMs! >= 0);
  } finally { await adapter.dispose(); }
});

it('passes through frameworkHint and providerDiagnostic from UIA host responses', async () => {
  const adapter = new FlaUiAdapter(getDefaultConfig(process.cwd()));
  const code = `process.stdin.resume(); process.stdin.on('end', () => {
    console.log(JSON.stringify({
      schemaVersion: '1.0', protocolVersion: '1.0', requestId: 'f1', success: true, inspectionVersion: 5,
      frameworkHint: 'cef-chromium', providerDiagnostic: 'chromium-axtree-empty-or-disabled'
    }));
  });`;
  (adapter as any).resolveHostCommand = () => ({ command: process.execPath, args: ['-e', code] });
  try {
    const result = await adapter.inspect({ pid: 1 });
    assert.equal(result.success, true);
    assert.equal(result.frameworkHint, 'cef-chromium');
    assert.equal(result.providerDiagnostic, 'chromium-axtree-empty-or-disabled');
  } finally { await adapter.dispose(); }
});

it('responseFormat outline preserves IDs/states/propertyIssues/metadata, collapses only transparent wrappers, and shrinks payload vs compact', async t => {
  const rect = { x: 10, y: 20, width: 120, height: 32 };
  const deepLeaf = (id: number, parentId: number, name: string, aid: string, extra: Partial<UiNode> = {}): UiNode => ({
    id, parentId, controlType: 'Button', name, automationId: aid, className: 'System.Windows.Controls.Button',
    bounds: rect, relativeBounds: rect, isEnabled: true, isOffscreen: false, children: [], ...extra,
  });
  // Transparent chain (ids 10, 11, 12) wrapping leaf #13 -> 3 collapsed wrappers.
  const wrappedChain: UiNode = {
    id: 10, parentId: 1, controlType: 'Pane', className: 'Border', bounds: rect, relativeBounds: rect,
    isEnabled: true, isOffscreen: false, states: { toggle: 'unsupported', selection: 'unsupported', expandCollapse: 'unsupported' },
    children: [{
      id: 11, parentId: 10, controlType: 'Custom', className: 'ContentPresenter', bounds: rect, relativeBounds: rect,
      children: [{
        id: 12, parentId: 11, controlType: 'Group', className: 'StackPanel', bounds: rect, relativeBounds: rect,
        children: [deepLeaf(13, 12, 'Save', 'btnSave', { isEnabled: false })],
      }],
    }],
  };
  // Non-transparent single-child wrappers that MUST NOT be collapsed:
  const statefulWrapper: UiNode = {
    id: 20, parentId: 1, controlType: 'Group', states: { toggle: 'unsupported', selection: 'unsupported', expandCollapse: 'Expanded' },
    children: [deepLeaf(21, 20, 'Dark Mode', 'chkDark', { controlType: 'CheckBox', states: { toggle: 'On', selection: 'unsupported', expandCollapse: 'unsupported' } })],
  };
  const issueWrapper: UiNode = {
    id: 30, parentId: 1, controlType: 'Group', propertyIssues: ['NameUnavailable'],
    children: [deepLeaf(31, 30, 'Hidden Action', 'btnHidden', { isOffscreen: true })],
  };
  const disabledWrapper: UiNode = {
    id: 40, parentId: 1, controlType: 'Pane', isEnabled: false,
    children: [deepLeaf(41, 40, 'Inside Disabled', 'btnInside')],
  };
  const snapshot: UiInspectResult = {
    schemaVersion: '1.0', protocolVersion: '1.0', requestId: 'outline-1', success: true,
    pid: 42, hwnd: '0x2A', treeComplete: false, truncated: true, truncateReason: 'maxDepth',
    frameworkHint: 'wpf', providerDiagnostic: 'none', annotatedPngBase64: 'AA==',
    timings: { windowResolveMs: 2, treeReadMs: 8, hostTotalMs: 12 },
    queryResult: { status: 'unique', searchComplete: true, visitedNodes: 10, matches: [deepLeaf(13, 12, 'Save', 'btnSave', { isEnabled: false })] },
    tree: {
      id: 1, parentId: null, controlType: 'Window', name: 'Settings', automationId: 'MainWindow',
      className: 'Window', bounds: rect, relativeBounds: rect,
      children: [wrappedChain, statefulWrapper, issueWrapper, disabledWrapper],
    },
  };

  const compactRes = uiResponse(snapshot, 'compact');
  const outlineRes = uiResponse(snapshot, 'outline');
  const outlineUncollapsedRes = uiResponse(snapshot, 'outline', undefined, false);

  const compactText = (compactRes.content[0] as { text: string }).text;
  const outlineText = (outlineRes.content[0] as { text: string }).text;
  const uncollapsedText = (outlineUncollapsedRes.content[0] as { text: string }).text;
  const outline = JSON.parse(outlineText);
  const uncollapsed = JSON.parse(uncollapsedText);

  assert.equal(outline.responseFormat, 'outline');
  assert.equal(outline.tree, undefined);
  assert.equal(typeof outline.treeOutline, 'string');
  assert.deepEqual(outlineRes.content[1], compactRes.content[1], 'screenshot block stays intact');
  assert.equal(outline.summary.observedNodes, 11);
  assert.equal(outline.summary.collapsedLayoutWrappers, 3);
  assert.equal(outline.summary.treeComplete, false);
  assert.equal(outline.summary.truncateReason, 'maxDepth');
  assert.equal(outline.frameworkHint, 'wpf');
  assert.equal(outline.providerDiagnostic, 'none');
  assert.deepEqual(outline.timings, snapshot.timings);
  assert.equal(outline.queryResult.matches[0].id, 13);
  assert.ok(Array.isArray(outline.expansionRequests) && outline.expansionRequests.length > 0);
  assert.ok(typeof outline.expansionNotice === 'string');

  // Transparent wrappers #10, #11, #12 collapsed onto #13 with count; non-transparent wrappers kept.
  assert.ok(!outline.treeOutline.includes('#10'));
  assert.ok(!outline.treeOutline.includes('#11'));
  assert.ok(!outline.treeOutline.includes('#12'));
  assert.match(outline.treeOutline, /^Window #1 "Settings" aid=MainWindow/m);
  assert.match(outline.treeOutline, /^  Button #13 "Save" aid=btnSave \[disabled\] \(\+3 wrappers\)/m);
  assert.match(outline.treeOutline, /^  Group #20 \[expandCollapse=Expanded\]/m);
  assert.match(outline.treeOutline, /^    CheckBox #21 "Dark Mode" aid=chkDark \[toggle=On\]/m);
  assert.match(outline.treeOutline, /^  Group #30 \[issues=\[NameUnavailable\]\]/m);
  assert.match(outline.treeOutline, /^    Button #31 "Hidden Action" aid=btnHidden \[offscreen\]/m);
  assert.match(outline.treeOutline, /^  Pane #40 \[disabled\]/m);
  assert.ok(!outline.treeOutline.includes('unsupported'), 'unsupported states must not bloat outline');

  // collapseLayoutWrappers: false keeps transparent wrappers and reports 0 collapsed.
  assert.equal(uncollapsed.summary.collapsedLayoutWrappers, 0);
  assert.ok(uncollapsed.treeOutline.includes('#10'));
  assert.ok(uncollapsed.treeOutline.includes('#11'));
  assert.ok(uncollapsed.treeOutline.includes('#12'));
  assert.ok(uncollapsed.treeOutline.split('\n').length > outline.treeOutline.split('\n').length);

  // Outline payload is significantly smaller than compact JSON tree.
  assert.ok(outlineText.length < compactText.length, `outline=${outlineText.length}, compact=${compactText.length}`);
  t.diagnostic(`UI payload size: outline=${outlineText.length} chars, uncollapsed=${uncollapsedText.length} chars, compact=${compactText.length} chars`);
});
