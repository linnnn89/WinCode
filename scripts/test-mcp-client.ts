import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { contractHash, toolsContractHash } from '../src/Gateway/Protocol.js';

/** One child process/connection, isolated workspace, compiled production handlers. */
async function verify() {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wincode-stdio-'));
  const client = new Client({ name: 'wincode-runtime-probe', version: '1' });
  let transport: StdioClientTransport | undefined;
  try {
    // check.mjs runs this after parallel regression, so native startup does not compete with its test workers.
    const { resolveTrayEndpoint } = await import(pathToFileURL(path.join(repo, 'dist/Gateway/TrayClient.js')).href);
    // 冷启动预热：刚发布的 .NET 可执行文件在 CI 首次执行可能被 Defender 扫描拖过生产 3 秒超时（631f8ba 记录过 3049 ms 的失败）。
    // 先不计时地启动同一文件一次，让验收仍按生产 resolver 的原合同执行；不放宽超时、断言，也不重试。
    const trayExecutable = path.join(repo, 'tools/WinCode.Tray/bin/Release/net10.0-windows/win-x64/publish/WinCode.Tray.exe');
    const warmupStarted = performance.now();
    await promisify(execFile)(trayExecutable, ['--endpoint'], { windowsHide: true, timeout: 30000, maxBuffer: 4096 }).catch(() => undefined);
    const warmupMs = performance.now() - warmupStarted;
    const endpointStarted = performance.now();
    assert.match(await resolveTrayEndpoint(new AbortController().signal), /^WinCode\.Tray\.v1\.S-1-/);
    const trayEndpoint = { verified: true, durationMs: performance.now() - endpointStarted, warmupMs };
    const lines = Array.from({ length: 60 }, (_, index) => index === 49 ?
      'export function RuntimeProbeTarget() { return "RUNTIME_TARGET_BODY"; }' : `// padding ${index + 1}`);
    await fs.writeFile(path.join(root, 'Target.ts'), lines.join('\n'));
    await fs.writeFile(path.join(root, 'package.json'), '{"name":"runtime-probe"}');
    const distUrl = (name: string) => JSON.stringify(pathToFileURL(path.join(repo, 'dist', name)).href);
    const bootstrap = path.join(root, 'probe.mjs');
    await fs.writeFile(bootstrap, `
import { getDefaultConfig } from ${distUrl('Core/Config.js')};
import { ToolRouter } from ${distUrl('Core/ToolRouter.js')};
import { WinCodeMcpServer } from ${distUrl('Gateway/McpServer.js')};
const config = getDefaultConfig(${JSON.stringify(root)});

config.adapters.flaui.enabled = false;
config.adapters.repomix.useCli = false;
const server = new WinCodeMcpServer(new ToolRouter(config));
process.stdin.on('end', () => { void server.stop(); });
process.on('SIGTERM', () => { void server.stop(); });
await server.start();
`);
    transport = new StdioClientTransport({ command: process.execPath, args: [bootstrap], cwd: root, stderr: 'pipe' });
    await client.connect(transport);
    await assert.rejects(client.callTool({ name: 'missing_tool', arguments: {} }),
      (error: any) => error.code === -32602, 'unknown tool must travel through the stdio protocol-error channel');
    const tools = (await client.listTools()).tools;
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      assert.notEqual(result.isError, true, JSON.stringify(result));
      assert.ok(Array.isArray(result.content) && result.content[0]?.type === 'text');
      return JSON.parse((result.content as { text: string }[])[0].text);
    };
    const hello = await call('wincode_hello_world', { toolName: 'wincode_prepare_context' });
    assert.equal(hello.runtime.build.status, 'verified', 'run npm run build before this probe');
    assert.equal(hello.toolContract.schemaHash, toolsContractHash(tools));
    assert.equal(hello.toolContract.toolCount, tools.length);
    const schema = tools.find(tool => tool.name === 'wincode_prepare_context')!.inputSchema;
    assert.deepEqual(hello.toolContract.tool.inputSchema, schema);
    assert.equal(hello.toolContract.tool.schemaHash, contractHash(schema));
    for (const key of ['scopeFiles', 'symbol', 'lineRanges']) assert.ok(Object.hasOwn(schema.properties!, key));
    const found = await call('wincode_search_text', { query: 'RuntimeProbeTarget', scopePaths: ['Target.ts'] });
    assert.deepEqual(found.matches.map((item: any) => [item.file, item.line]), [['Target.ts', 50]]);
    const discovered = await call('wincode_prepare_context', found.matches[0].nextRequest);
    assert.equal(discovered.coverage.allRequestedCovered, true);
    assert.ok(discovered.evidence[0].snippet.includes(lines[49]));
    const outline = await call('wincode_file_outline', { file: 'Target.ts' });
    assert.equal(outline.fileLineCount, 60);
    assert.equal(outline.sizeBytes, Buffer.byteLength(lines.join('\n')));
    assert.equal(outline.symbols[0].line, 50);
    const pastEof = await call('wincode_prepare_context', { task: 'Read tail', lineRanges: [{ file: 'Target.ts', startLine: 58, endLine: 70 }] });
    assert.equal(pastEof.coverage.allRequestedCovered, false);
    const corrected = await call('wincode_prepare_context', pastEof.coverage.details[0].nextRequest);
    assert.equal(corrected.evidence[0].snippet, lines.slice(57).join('\n'));
    assert.equal(corrected.summary.status, 'complete');
    const symbol = await call('wincode_prepare_context', { task: 'Inspect runtime target', scopeFiles: ['Target.ts'], symbol: 'RuntimeProbeTarget' });
    assert.ok(symbol.evidence.some((item: any) => item.file === 'Target.ts' && item.line === 50 && item.snippet.includes('RUNTIME_TARGET_BODY')));
    const range = await call('wincode_prepare_context', { task: 'Inspect runtime target', lineRanges: [{ file: 'Target.ts', startLine: 50, endLine: 50 }] });
    assert.ok(range.evidence.some((item: any) => item.startLine === 50 && item.endLine === 50 && item.snippet === lines[49]));
    const tolerant = await call('wincode_prepare_context', { task: 'Inspect target',
      lineRanges: [{ file: 'Target.ts', startLine: 50, endLine: 50, futureMetadata: 'ignored' }], scopeFile: ['DoesNotExist.ts'] });
    assert.ok(tolerant.evidence.some((item: any) => item.startLine === 50 && item.endLine === 50 && item.snippet === lines[49]),
      'unknown fields do not alter the declared exact range');
    const invalid = await client.callTool({ name: 'wincode_prepare_context', arguments: { task: 'Inspect target', scopeFiles: 'Target.ts' } });
    assert.equal(invalid.isError, true);
    const after = await call('wincode_hello_world');
    assert.deepEqual(after.runtime, hello.runtime);
    console.log(JSON.stringify({ status: 'passed', transport: 'stdio', productionHandlers: true,
      upstreams: false, gui: false, codexConnectionVerified: false, version: hello.version,
      runtime: hello.runtime, schemaHash: hello.toolContract.schemaHash, toolCount: tools.length, trayEndpoint,
      resourceCleanup: { observation: 'before shutdown; not proof of process exit', value: hello.health?.resourceCleanup ?? null },
      checks: ['published Tray endpoint', 'initialize', 'tools/list', 'hello schema agreement', 'literal search to source', 'file outline', 'EOF correction to source',
        'symbol body at line 50', 'exact range body', 'unknown fields ignored', 'known field type rejected', 'stable instance'] }, null, 2));
  } finally {
    try { await client.close(); } finally {
      try { await transport?.close(); } finally {
        assert.equal(path.dirname(root), os.tmpdir());
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  }
}

verify().catch(error => { console.error(error); process.exitCode = 1; });
