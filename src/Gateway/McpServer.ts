import { Server, ProtocolError, ProtocolErrorCode, type Tool } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import path from 'node:path';
import { ToolRouter, WorkspaceRecoveryRequiredError } from '../Core/ToolRouter.js';
import { absoluteWorkspace, DynamicWorkspaces, WorkspaceSelectionError, type WorkspaceUse } from '../Core/DynamicWorkspaces.js';
import { dynamicNavigationPath } from '../Core/CodeNavigation.js';
import { getDefaultConfig, WINCODE_VERSION } from '../Core/Config.js';
import { AbortError, TimeoutError } from '../Core/ResourceManager.js';
import { ADMISSION_LIMITS, RequestLease, ServerBusyError } from '../Core/RequestAdmission.js';
import { checkOperation } from '../Core/OperationContext.js';
import { CodeQueryError } from '../Core/CodeQueries.js';
import { WorkspaceMismatchError } from '../Core/WorkspaceContracts.js';
import { connectionGuide } from './ConnectionGuide.js';
import { ToolRegistry } from './ToolRegistry.js';
import { toolErrorResult, codeRecoveryAction, type ToolExecutionContext } from './ToolDefinition.js';

export class WinCodeMcpServer {
  private server: Server;
  private stopPromise: Promise<void> | null = null;
  private startPromise: Promise<void> | null = null;
  onDisconnect?: () => void;
  private readonly registry: ToolRegistry;
  private readonly dynamic?: DynamicWorkspaces;

  constructor(private readonly router: ToolRouter) {
    const dynamic = router.config.workspaceMode === 'dynamic';
    this.registry = new ToolRegistry(dynamic, router.config.backgroundUi, router.config.isolatedKeyboard, Boolean(router.config.uiShortcutWindow), router.config.capabilities);
    if (dynamic) this.dynamic = new DynamicWorkspaces(router);
    const instructions = [
      dynamic && 'For each project tool call, send the current task directory or the absolute project path named by the user as workspacePath. workspace_open uses path. Concurrent tasks select their own projects.',
      router.config.backgroundUi && 'Background UI is enforced. Inspect by PID and HWND. Only the launcher-bound window accepts direct writes.',
      router.config.uiShortcutWindow && 'Use wincode_ui_shortcut only for shortcuts declared by the bound WPF window. Check the application for the result.',
    ].filter(Boolean).join(' ');
    this.server = new Server({ name: 'wincode-agent-gateway', version: WINCODE_VERSION }, { capabilities: { tools: {} },
      ...(instructions ? { instructions } : {}) });
    this.server.onclose = () => this.onDisconnect?.();
    this.registerHandlers();
  }

  private registerHandlers(): void {
    this.server.setRequestHandler('tools/list', async (_request, ctx) => {
      let lease: RequestLease | undefined;
      try {
        const signal = ctx.mcpReq.signal ? AbortSignal.any([ctx.mcpReq.signal, this.router.shutdownSignal]) : this.router.shutdownSignal;
        lease = this.router.admission.acquire('status', signal, this.router.config.timeouts.commandProbeMs);
        return { tools: this.registry.list() };
      } catch (error) {
        if (error instanceof ServerBusyError) throw new ProtocolError(ProtocolErrorCode.InternalError, error.message,
          { errorCode: 'SERVER_BUSY', workStarted: false, retryable: true, admission: error.admission });
        throw error;
      } finally { lease?.release(); }
    });
    this.server.setRequestHandler('tools/call', async (request, ctx) => {
      const { name, arguments: input = {} } = request.params;
      let signal = ctx.mcpReq.signal ? AbortSignal.any([ctx.mcpReq.signal, this.router.shutdownSignal]) : this.router.shutdownSignal;
      if (this.router.isShuttingDown || signal?.aborted) {
        return toolErrorResult(this.router.isShuttingDown ? 'SHUTDOWN' : 'CANCELLED',
          this.router.isShuttingDown ? 'WinCode is shutting down; tool call rejected.' : 'Tool call was cancelled.',
          this.router.isShuttingDown ? 'restart_gateway' : 'none');
      }
      const definition = this.registry.resolve(name);
      if (!definition) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown tool: ${name}`);
      let toolSnapshot: Tool[] | undefined;
      const listTools = () => toolSnapshot ??= this.registry.list();
      const context: ToolExecutionContext = { router: this.router, signal, listTools, schemaHash: this.registry.schemaHash };
      let args: Record<string, unknown>;
      let root: string | undefined;
      const rootsToConfirm = new Set<string>();
      try {
        const argumentBytes = Buffer.byteLength(JSON.stringify(input), 'utf8');
        if (argumentBytes > ADMISSION_LIMITS.argumentBytes) return toolErrorResult('INVALID_ARGUMENT',
          'Tool arguments exceed the UTF-8 serialization budget; reduce the input.', 'correct_arguments',
          { argumentBytes, maxArgumentBytes: ADMISSION_LIMITS.argumentBytes });
        if (!definition.desktopOnly && input.workspacePath !== undefined) root = absoluteWorkspace(input.workspacePath);
        if (this.dynamic && definition.workspaceControl) {
          const target = absoluteWorkspace(input.path);
          if (root && root !== target) rootsToConfirm.add(root);
          root = target;
        }
        const config = this.router.config;
        const paths = this.dynamic && root && path.relative(config.workspaceRoot, root) !== ''
          ? getDefaultConfig(root) : config;
        const selectedRoot = this.dynamic && root;
        args = this.registry.prepare(name, input, { paths, listTools, normalizePath: selectedRoot
          ? value => dynamicNavigationPath(value, selectedRoot, rootsToConfirm) : undefined });
        context.unbound = Boolean(this.dynamic && !root);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return definition.invalidArguments?.(message) ?? toolErrorResult('INVALID_ARGUMENT', message, 'correct_arguments');
      }
      let acquired = false;
      let lease: RequestLease | undefined;
      let selected: WorkspaceUse | undefined;
      let failure: unknown;
      try {
        if (!this.dynamic) {
          if (root) this.router.assertWorkspace(root);
          if (definition.workspaceControl) this.router.assertWorkspace(args.path as string);
        }
        const lane = definition.requestLane ?? 'business';
        lease = this.router.admission.acquire(lane, signal, lane === 'status'
          ? this.router.config.timeouts.commandProbeMs : this.router.requestBudget(definition.requestBudget, args));
        signal = lease.signal; context.signal = signal;
        if (lane !== 'status' && this.startPromise) await this.router.admission.waitFor(this.startPromise, lease);
        if (this.dynamic && root) {
          selected = await this.dynamic.acquire(root, lease, lane === 'status', rootsToConfirm);
          context.router = selected.router;
          // A validated Windows short path can differ from the root bound to this router.
          if (definition.workspaceControl) args.path = selected.router.config.workspaceRoot;
          if (selected.ready) await this.router.admission.waitFor(selected.ready, lease);
        }
        if (lane !== 'status' && !definition.workspaceControl) {
          await context.router.acquireRequestSlot(signal, definition.allowDuringWorkspaceRecovery);
          acquired = true;
        }
        checkOperation(lease.operation);
        lease.workStarted = true;
        const result = await definition.execute(args, context);
        try { checkOperation(lease.operation); }
        catch (error) {
          if (!definition.preserveOutcomeOnInterruption) throw error;
          // Keep mutation evidence while still accounting for the interrupted request.
          failure = error;
        }
        return result;
      } catch (error) {
        failure = error;
        if (error instanceof ServerBusyError) return toolErrorResult('SERVER_BUSY', error.message, 'retry_later',
          { workStarted: false, retryable: true, lane: error.lane, admission: error.admission });
        if (error instanceof WorkspaceMismatchError)
          return toolErrorResult(error.errorCode, error.message, 'select_workspace_connection',
            { activeWorkspace: error.activeWorkspace, requestedWorkspace: error.requestedWorkspace,
              connectionGuide: connectionGuide(error.requestedWorkspace) });
        if (error instanceof WorkspaceSelectionError && !signal.aborted)
          return toolErrorResult(error.errorCode, error.message, error.errorCode === 'WORKSPACE_RECOVERY_REQUIRED' ? 'restart_gateway' :
            error.errorCode === 'WORKSPACE_BUSY' ? 'retry_later' : 'correct_arguments',
            { requestedWorkspace: root, workStarted: false });
        // 同根恢复失败必须携带真实恢复状态；取消不能掩盖已发生的部分状态变更。
        const recovery = error instanceof WorkspaceRecoveryRequiredError ? error.recovery
          : this.dynamic && root && !selected ? null : context.router.workspaceRecoveryState;
        const details = recovery ? { workspaceRecovery: recovery } : {};
        if (signal.reason instanceof TimeoutError || error instanceof TimeoutError)
          return toolErrorResult('REQUEST_TIMEOUT', 'Tool request deadline exceeded, including queue wait.',
            recovery?.recoveryAction ?? 'inspect_error', { ...details, workStarted: lease?.workStarted ?? false, retryable: false });
        if (error instanceof AbortError || (error instanceof Error && error.name === 'AbortError') || signal?.aborted)
          return toolErrorResult('CANCELLED', 'Tool call was cancelled.', recovery?.recoveryAction ?? 'none', details);
        if (error instanceof WorkspaceRecoveryRequiredError)
          return toolErrorResult('WORKSPACE_RECOVERY_REQUIRED', error.message, error.recovery.recoveryAction, details);
        if (error instanceof CodeQueryError)
          return toolErrorResult(error.errorCode, error.message, recovery?.recoveryAction ?? codeRecoveryAction(error.errorCode), details);
        return toolErrorResult(this.router.isShuttingDown ? 'SHUTDOWN' : 'TOOL_EXECUTION_FAILED',
          error instanceof Error ? error.message : String(error),
          recovery?.recoveryAction ?? (this.router.isShuttingDown ? 'restart_gateway' : 'inspect_error'), details);
      } finally {
        if (acquired) context.router.endRequest();
        selected?.release();
        lease?.release(failure);
      }
    });
  }

  start(): Promise<void> {
    this.startPromise ??= this.startOnce();
    return this.startPromise;
  }

  private async startOnce(): Promise<void> {
    // Connect first so EOF can cancel even a slow initialization; tool calls await startPromise.
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    if (!this.dynamic || this.router.config.workspaceRootSource === 'argument') await this.router.initialize();
    if (this.router.isShuttingDown) throw new AbortError('Gateway startup cancelled.');
    console.error(`[WinCode Gateway] MCP Server ${WINCODE_VERSION} running on stdio transport.`);
  }

  /** Concurrent stop callers share the existing shutdown path. */
  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = this.stopOnce();
    return this.stopPromise;
  }

  private async stopOnce(): Promise<void> {
    const failures: unknown[] = [];
    const stopped = await Promise.allSettled([this.router.dispose(), this.dynamic?.dispose()]);
    for (const result of stopped) if (result.status === 'rejected') failures.push(result.reason);
    try { await this.server.close(); }
    catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Gateway shutdown failed.');
  }
}
