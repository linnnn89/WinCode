import { spawn, ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IAdapter, AdapterHealth, AdapterLastError } from './IAdapter.js';
import { WinCodeConfig } from '../Core/Config.js';
import { checkOperation, type OperationContext } from '../Core/OperationContext.js';
import {
  ResourceManager,
  Mutex,
  TimeoutError,
  AbortError,
  killProcessTree,
} from '../Core/ResourceManager.js';
import {
  UiInspectRequest,
  validateUiQuery,
  validateUiScope,
  validateUiAction,
  isUiAction,
  hasBackgroundTarget,
  sameUiWindow,
  UI_INSPECTION_VERSIONS,
  UiInspectResult,
  UiErrorCodes,
  UI_INSPECT_DEFAULTS,
  UiListWindowsRequest, validateWindowQuery,
} from '../Core/UiContracts.js';

export class FlaUiAdapter implements IAdapter {
  readonly name = 'FlaUiAdapter';
  readonly description =
    'Windows UI Automation (FlaUI.UIA3) runtime inspect adapter for bounded control tree and screenshot evidence.';

  private config: WinCodeConfig;
  private resources?: ResourceManager;
  private activeProcess: ChildProcess | null = null;
  private cleanupActive: (() => Promise<boolean>) | null = null;
  private shuttingDown = false;
  private healthCache: { at: number; value: AdapterHealth } | null = null;
  private readonly inspectionVersionCache = new Map<string, number>();
  lastError: AdapterLastError | null = null;

  constructor(config: WinCodeConfig, resources?: ResourceManager, private readonly mutex = new Mutex()) {
    this.config = config;
    this.resources = resources;
  }

  get isRunning(): boolean {
    return this.activeProcess !== null;
  }

  async initialize(): Promise<void> {
    // 启动只核对平台、配置和发布文件；首次 UI 请求自行执行，显式 diagnose 才发 health。
    // 通过文件检查不能证明原生 Host 可运行，因此不写入成功健康观察。
    const health = await this.probeHealth(undefined, true);
    if (!health.available && health.lastError) {
      this.lastError = health.lastError;
    }
  }

  resolveHostCommand(): { command: string; args: string[] } | null {
    if (this.config.adapters.flaui?.customHostPath) {
      const customPath = path.resolve(this.config.adapters.flaui.customHostPath);
      if (fs.existsSync(customPath)) {
        return { command: customPath, args: [] };
      }
      throw new Error(`Configured customHostPath "${customPath}" was not found.`);
    }

    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const installRoot = path.resolve(currentDir, '../..');

    const candidateExes = [
      path.resolve(installRoot, 'tools/WinCode.UIA.Host/bin/Release/net10.0-windows/win-x64/publish/WinCode.UIA.Host.exe'),
    ];
    if (this.config.adapters.flaui.hostMode === 'development')
      candidateExes.push(path.resolve(installRoot, 'tools/WinCode.UIA.Host/bin/Debug/net10.0-windows/win-x64/WinCode.UIA.Host.exe'));

    for (const cand of candidateExes) {
      if (fs.existsSync(cand)) {
        return { command: cand, args: [] };
      }
    }

    // Fallback: dotnet run against project file if dotnet is available
    const projPath = path.resolve(installRoot, 'tools/WinCode.UIA.Host/WinCode.UIA.Host.csproj');
    if (this.config.adapters.flaui.hostMode === 'development' && fs.existsSync(projPath)) {
      return { command: 'dotnet', args: ['run', '--project', projPath, '--no-build', '--'] };
    }

    return null;
  }

  /** Key capability cache by executable path, args, mtime and size so replaced or older hosts are re-probed. */
  private getHostBinaryKey(): string | null {
    let host: { command: string; args: string[] } | null;
    try { host = this.resolveHostCommand(); } catch { return null; }
    if (!host) return null;
    try {
      const stat = fs.statSync(host.command);
      if (!stat.isFile()) return null;
      return JSON.stringify({ command: host.command, args: host.args, mtimeMs: stat.mtimeMs, size: stat.size });
    } catch {
      return null;
    }
  }

  private recordInspectionVersion(result: UiInspectResult, binaryKey: string | null): void {
    if (!binaryKey || result.success !== true || typeof result.inspectionVersion !== 'number' || !Number.isSafeInteger(result.inspectionVersion)) return;
    if (this.inspectionVersionCache.size >= 16 && !this.inspectionVersionCache.has(binaryKey)) {
      const oldest = this.inspectionVersionCache.keys().next().value;
      if (oldest !== undefined) this.inspectionVersionCache.delete(oldest);
    }
    this.inspectionVersionCache.set(binaryKey, result.inspectionVersion);
  }

  async checkHealth(timeoutMs?: number, operation?: OperationContext): Promise<AdapterHealth> {
    checkOperation(operation);
    const health = await this.probeHealth(timeoutMs, false, operation);
    // Availability and recent operation failure are different facts. A successful/cached
    // health probe must not erase a recent inspect timeout or cleanup failure.
    const latest = [health.lastError, this.lastError].filter(Boolean)
      .sort((a, b) => b!.at.localeCompare(a!.at))[0];
    return { ...health, lastError: latest ?? undefined };
  }

  getRuntimeStatus() {
    return { isRunning: this.activeProcess !== null, activePid: this.activeProcess?.pid ?? null,
      shuttingDown: this.shuttingDown, hostMode: this.config.adapters.flaui.hostMode ?? 'release', lastError: this.lastError };
  }

  getKnownHealth(): { observedAt: string | null; health: AdapterHealth | null } {
    if (!this.config.adapters.flaui.enabled) return { observedAt: null, health: {
      available: false, source: 'unavailable' as const, details: 'FlaUI adapter disabled by configuration.',
    } };
    return { observedAt: this.healthCache ? new Date(this.healthCache.at).toISOString() : null,
      health: this.healthCache ? { ...this.healthCache.value, lastError: this.lastError ?? this.healthCache.value.lastError } : null };
  }

  private async probeHealth(timeoutMs?: number, validateOnly = false, operation?: OperationContext): Promise<AdapterHealth> {
    if (this.shuttingDown) return { available: false, source: 'unavailable', details: 'FlaUI is shutting down.' };
    if (timeoutMs === undefined && this.healthCache && Date.now() - this.healthCache.at < 5_000) {
      return this.healthCache.value;
    }

    if (process.platform !== 'win32') {
      const val: AdapterHealth = {
        available: false,
        source: 'unavailable',
        details: 'FlaUI UIA Host requires Windows OS.',
        lastError: {
          at: new Date().toISOString(),
          reason: 'unavailable',
          message: 'FlaUI UIA Host requires Windows OS.',
          recoverable: false,
        },
      };
      this.healthCache = { at: Date.now(), value: val };
      return val;
    }

    if (!this.config.adapters.flaui?.enabled) {
      const val: AdapterHealth = {
        available: false,
        source: 'unavailable',
        details: 'FlaUI adapter is disabled in configuration.',
      };
      this.healthCache = { at: Date.now(), value: val };
      return val;
    }

    let host: { command: string; args: string[] } | null = null;
    try {
      host = this.resolveHostCommand();
    } catch (cfgErr) {
      const msg = cfgErr instanceof Error ? cfgErr.message : String(cfgErr);
      const val: AdapterHealth = {
        available: false,
        source: 'unavailable',
        details: msg,
        lastError: {
          at: new Date().toISOString(),
          reason: 'error',
          message: msg,
          recoverable: false,
        },
      };
      this.healthCache = { at: Date.now(), value: val };
      return val;
    }

    if (!host) {
      const val: AdapterHealth = {
        available: false,
        source: 'unavailable',
        details: 'WinCode.UIA.Host binary or project was not found.',
        lastError: {
          at: new Date().toISOString(),
          reason: 'unavailable',
          message: 'WinCode.UIA.Host binary not found. Run dotnet publish first.',
          recoverable: true,
        },
      };
      this.healthCache = { at: Date.now(), value: val };
      return val;
    }

    if (validateOnly) return { available: false, source: 'unavailable', details: 'UIA runtime has not been probed.' };

    checkOperation(operation);
    const probeTimeout = Math.max(1, Math.min(timeoutMs ?? this.config.timeouts?.healthProbeMs ?? 3_000, (operation?.deadline ?? Infinity) - Date.now()));
    const probeAbortController = new AbortController();
    const probeSignal = operation?.signal ? AbortSignal.any([operation.signal, probeAbortController.signal]) : probeAbortController.signal;
    const probeTimer = setTimeout(() => probeAbortController.abort(), probeTimeout);
    probeTimer.unref?.();

    try {
      return await this.mutex.runExclusive(async () => {
        // 并发首次诊断排队后复查；显式 timeout 仍表示调用方要求新探测。
        if (timeoutMs === undefined && this.healthCache && Date.now() - this.healthCache.at < 5_000)
          return this.healthCache.value;
        const binaryKey = this.getHostBinaryKey();
        const res = await this.executeHost(
          {
            schemaVersion: '1.0',
            requestId: 'health-probe',
            action: 'health',
            pid: 0,
          },
          probeTimeout,
          probeSignal
        );
        this.recordInspectionVersion(res, binaryKey);

        if (res.success && res.status === 'healthy') {
          const val: AdapterHealth = {
            available: true,
            source: 'installed',
            version: res.hostIdentity?.version,
            details: `WinCode.UIA.Host is responsive; version=${res.hostIdentity?.version ?? 'unknown'}; configuration=${res.hostIdentity?.configuration ?? 'unknown'}.`,
          };
          this.healthCache = { at: Date.now(), value: val };
          return val;
        }

        throw new Error(res.errorMessage || 'Host probe failed');
      }, probeSignal, operation?.queue);
    } catch (err) {
      const isAbort = err instanceof AbortError || probeAbortController.signal.aborted;
      const msg = isAbort
        ? `Health probe timed out after ${probeTimeout}ms.`
        : err instanceof Error
        ? err.message
        : String(err);
      const val: AdapterHealth = {
        available: false,
        source: 'unavailable',
        details: `Host probe failed: ${msg}`,
        lastError: {
          at: new Date().toISOString(),
          reason: isAbort ? 'timeout' : 'error',
          message: msg,
          recoverable: true,
        },
      };
      this.healthCache = { at: Date.now(), value: val };
      return val;
    } finally {
      clearTimeout(probeTimer);
    }
  }

  async listWindows(request: UiListWindowsRequest, signal?: AbortSignal, operation?: OperationContext): Promise<UiInspectResult> {
    try { validateWindowQuery(request); }
    catch (error) {
      return { schemaVersion: '1.0', protocolVersion: '1.0', requestId: randomUUID(), success: false,
        errorCode: UiErrorCodes.INVALID_ARGUMENT, errorMessage: (error as Error).message };
    }
    // Reuse the same queue, cancellation deadline and exit-confirmed cleanup as inspection.
    return this.inspect({ ...request, action: 'listWindows', timeoutMs: 3000 }, signal, operation);
  }

  /**
   * 语义操作与只读取证共享同一互斥、超时、取消与进程回收路径；
   * 差异只在请求校验与结果形状，避免出现第二套 Helper 生命周期。
   */
  async performUiAction(
    request: UiInspectRequest, signal?: AbortSignal, operation?: OperationContext
  ): Promise<UiInspectResult> {
    const result = await this.inspect(request, signal, operation);
    return result;
  }

  async inspect(
    request: UiInspectRequest, signal?: AbortSignal, operation?: OperationContext
  ): Promise<UiInspectResult> {
    const result = await this.inspectOnce(request, signal, operation);
    if (!result.success) this.lastError = {
      at: new Date().toISOString(),
      reason: result.errorCode === UiErrorCodes.TIMEOUT ? 'timeout' :
        result.errorCode === UiErrorCodes.CANCELLED ? 'cancelled' : 'error',
      message: `${result.errorCode}: ${result.errorMessage ?? 'Inspection failed.'}`.slice(0, 500), recoverable: true,
    };
    if (result.success && result.hostIdentity) {
      this.healthCache = { at: Date.now(), value: { available: true, source: 'installed',
        version: result.hostIdentity.version, details: 'UIA Host responded to the requested UI operation.' } };
    }
    return result;
  }

  private async inspectOnce(
    request: UiInspectRequest,
    signal?: AbortSignal,
    operation?: OperationContext
  ): Promise<UiInspectResult> {
    const requestId = request.requestId || randomUUID();
    const action = request.action ?? 'inspect';
    const backgroundOnly = this.config.backgroundUi && action !== 'listWindows' ? true : request.backgroundOnly;
    if ((this.config.backgroundUi || backgroundOnly) &&
        action !== 'inspect' && action !== 'setValue' && action !== 'listWindows' && action !== 'wpfShortcut')
      return { schemaVersion: '1.0', protocolVersion: '1.0', requestId, success: false,
        errorCode: UiErrorCodes.UI_BACKGROUND_ONLY, errorMessage: 'Background UI permits window listing, inspection, authorized ValuePattern writes and declared WPF shortcuts.' };
    try {
      if (this.config.backgroundUi && request.backgroundOnly === false) throw new Error('This connection requires backgroundOnly.');
      if ((request.backgroundOnly !== undefined && typeof request.backgroundOnly !== 'boolean') ||
          (backgroundOnly && action !== 'listWindows' && !hasBackgroundTarget(request)))
        throw new Error('backgroundOnly requires explicit pid and nonzero hwnd.');
      validateUiQuery(request.query, request.readStates);
      validateUiScope(request.scopePath, action);
      if (isUiAction(action)) validateUiAction(request);
    } catch (error) {
      return { schemaVersion: '1.0', protocolVersion: '1.0', requestId, success: false,
        errorCode: UiErrorCodes.INVALID_ARGUMENT, errorMessage: (error as Error).message };
    }
    const normRequest = { ...request, requestId, backgroundOnly };
    if (action === 'wpfShortcut' && (!this.config.backgroundUi || !sameUiWindow(request, this.config.uiShortcutWindow)))
      return { schemaVersion: '1.0', protocolVersion: '1.0', requestId, success: false,
        errorCode: UiErrorCodes.UI_WRITE_TARGET_DENIED, errorMessage: 'The launcher did not authorize this window for WPF shortcuts.' };
    if (action === 'type' && !this.config.isolatedKeyboard)
      return { schemaVersion: '1.0', protocolVersion: '1.0', requestId, success: false,
        errorCode: UiErrorCodes.UI_KEYBOARD_DISABLED, errorMessage: 'Global keyboard input requires an explicitly isolated keyboard session.' };
    if (backgroundOnly && action === 'setValue' && !sameUiWindow(request, this.config.uiWriteWindow))
      return { schemaVersion: '1.0', protocolVersion: '1.0', requestId, success: false,
        errorCode: UiErrorCodes.UI_WRITE_TARGET_DENIED, errorMessage: 'The launcher did not authorize this window for background writes.' };

    if (this.shuttingDown) {
      return {
        schemaVersion: '1.0',
        protocolVersion: '1.0',
        requestId,
        success: false,
        errorCode: UiErrorCodes.SHUTDOWN,
        errorMessage: 'WinCode is shutting down; UI inspection rejected.',
      };
    }

    if (process.platform !== 'win32') {
      return {
        schemaVersion: '1.0',
        protocolVersion: '1.0',
        requestId,
        success: false,
        errorCode: UiErrorCodes.PLATFORM_NOT_SUPPORTED,
        errorMessage: 'UI inspect is only supported on Windows.',
      };
    }

    if (normRequest.action !== 'listWindows' && !normRequest.pid && !normRequest.hwnd) {
      return {
        schemaVersion: '1.0',
        protocolVersion: '1.0',
        requestId,
        success: false,
        errorCode: UiErrorCodes.INVALID_ARGUMENT,
        errorMessage: 'Either pid or hwnd must be provided for UI inspection.',
      };
    }

    if (this.config.adapters.flaui?.enabled === false) {
      return {
        schemaVersion: '1.0',
        protocolVersion: '1.0',
        requestId,
        success: false,
        errorCode: UiErrorCodes.HOST_UNAVAILABLE,
        errorMessage: 'FlaUI adapter is disabled in configuration.',
      };
    }

    const effectiveTimeout =
      normRequest.timeoutMs ??
      this.config.adapters.flaui?.timeoutMs ??
      this.config.timeouts?.flauiInspectMs ??
      UI_INSPECT_DEFAULTS.TIMEOUT_MS;

    const deadline = Math.min(Date.now() + effectiveTimeout, operation?.deadline ?? Infinity);
    const deadlineController = new AbortController();
    const deadlineTimer = setTimeout(() => deadlineController.abort(), Math.max(1, deadline - Date.now()));
    const executionSignal = signal
      ? AbortSignal.any([signal, deadlineController.signal])
      : deadlineController.signal;

    try {
      return await this.mutex.runExclusive(async () => {
        if (this.shuttingDown) {
          return {
            schemaVersion: '1.0',
            protocolVersion: '1.0',
            requestId,
            success: false,
            errorCode: UiErrorCodes.SHUTDOWN,
            errorMessage: 'WinCode is shutting down; UI inspection rejected.',
          };
        }

        if (signal?.aborted) {
          return {
            schemaVersion: '1.0',
            protocolVersion: '1.0',
            requestId,
            success: false,
            errorCode: UiErrorCodes.CANCELLED,
            errorMessage: 'Inspection was cancelled before execution started.',
          };
        }

        // Older helpers can ignore new restrictions. Check before sending the target or input text.
        const binaryKey = this.getHostBinaryKey();
        const requiredVersion = action === 'wpfShortcut' ? UI_INSPECTION_VERSIONS.WPF_SHORTCUT :
          this.config.backgroundUi || backgroundOnly || action === 'type' ? UI_INSPECTION_VERSIONS.PROTECTED_UI :
          normRequest.scopePath && isUiAction(action) ? UI_INSPECTION_VERSIONS.PARENT_SCOPE : 0;
        if (requiredVersion) {
          // Protected UI and WPF shortcut paths always re-verify live helper capability before sending target/input.
          const cachedVersion = requiredVersion === UI_INSPECTION_VERSIONS.PARENT_SCOPE && binaryKey
            ? this.inspectionVersionCache.get(binaryKey) : undefined;
          if (cachedVersion === undefined || cachedVersion < requiredVersion) {
            const capability = await this.executeHost({ action: 'health', requestId: `${requestId}-capability`, pid: 0,
              backgroundOnly: backgroundOnly || undefined },
              Math.max(1, deadline - Date.now()), executionSignal);
            this.recordInspectionVersion(capability, binaryKey);
            if (capability.success !== true) {
              const timedOut = deadlineController.signal.aborted && !signal?.aborted && capability.errorCode === UiErrorCodes.CANCELLED;
              return { schemaVersion: '1.0', protocolVersion: '1.0', requestId, success: false,
                errorCode: timedOut ? UiErrorCodes.TIMEOUT : capability.errorCode ?? UiErrorCodes.HOST_ERROR,
                errorMessage: timedOut ? 'UI inspection deadline exceeded during capability check.' : 'UI helper capability check failed.' };
            }
            if (!Number.isSafeInteger(capability.inspectionVersion) || (capability.inspectionVersion ?? 0) < requiredVersion)
              return { schemaVersion:'1.0', protocolVersion:'1.0', requestId, success:false,
                errorCode:UiErrorCodes.VERSION_MISMATCH, errorMessage:`This UI request requires inspectionVersion ${requiredVersion}; no operation was sent.` };
            if (executionSignal.aborted || Date.now() >= deadline)
              return { schemaVersion:'1.0', protocolVersion:'1.0', requestId, success:false,
                errorCode: signal?.aborted ? UiErrorCodes.CANCELLED : UiErrorCodes.TIMEOUT,
                errorMessage:'UI operation interrupted during capability check.' };
          }
        }
        const result = await this.executeHost(normRequest, Math.max(1, deadline - Date.now()), executionSignal);
        this.recordInspectionVersion(result, binaryKey);
        if (deadlineController.signal.aborted && !signal?.aborted && result.errorCode === UiErrorCodes.CANCELLED) {
          return { ...result, errorCode: UiErrorCodes.TIMEOUT, errorMessage: 'UI inspection deadline exceeded.' };
        }
        return result;
      }, executionSignal, operation?.queue);
    } catch (err) {
      if (err instanceof AbortError) {
        return {
          schemaVersion: '1.0',
          protocolVersion: '1.0',
          requestId,
          success: false,
          errorCode: signal?.aborted ? UiErrorCodes.CANCELLED : UiErrorCodes.TIMEOUT,
          errorMessage: signal?.aborted ? 'UI inspection was cancelled.' : 'UI inspection deadline exceeded while queued.',
        };
      }
      return {
        schemaVersion: '1.0', protocolVersion: '1.0', requestId, success: false,
        errorCode: UiErrorCodes.HOST_ERROR,
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(deadlineTimer);
    }
  }

  /** 纯协议解释：版本不匹配时返回明确错误，不改变自有进程的生命周期。 */
  private parseHostResponse(stdoutData: string, request: UiInspectRequest & { requestId: string }): UiInspectResult {
    try {
      const parsed = JSON.parse(stdoutData.trim()) as UiInspectResult;
      const protectedUi = this.config.backgroundUi || request.backgroundOnly;
      if (protectedUi) {
        const inspection = (request.action ?? 'inspect') === 'inspect';
        const shortcut = request.action === 'wpfShortcut';
        const windowOperation = inspection || request.action === 'setValue' || shortcut;
        if (parsed.success && windowOperation && (!sameUiWindow(request, parsed) || parsed.requestId !== request.requestId ||
            request.action === 'setValue' && (parsed.action !== 'setValue' || parsed.actionMethod !== 'ValuePattern') ||
            shortcut && (parsed.action !== 'wpfShortcut' || parsed.actionMethod !== 'WpfRoutedKey' ||
              parsed.status !== 'shortcut-requested' || parsed.backgroundOnly !== true ||
              parsed.actionTarget?.automationId !== request.targetAutomationId || parsed.actionTarget?.className !== 'WinCode.WpfBackgroundShortcut.v1' ||
              (parsed.inspectionVersion ?? 0) < UI_INSPECTION_VERSIONS.WPF_SHORTCUT) ||
            !Number.isSafeInteger(parsed.inspectionVersion) || parsed.inspectionVersion! < UI_INSPECTION_VERSIONS.PROTECTED_UI))
          return { schemaVersion: '1.0', protocolVersion: '1.0', requestId: request.requestId, success: false,
            errorCode: UiErrorCodes.VERSION_MISMATCH, errorMessage: 'Background inspection did not confirm the requested window and helper version.' };
        if (parsed.screenshotPngBase64 || parsed.annotatedPngBase64) {
          const verified = inspection && parsed.success === true && parsed.backgroundOnly === true &&
            (request.capture === 'original' || request.capture === 'annotated') &&
            (parsed.captureMethod === 'printWindow' || parsed.captureMethod === 'printWindowDwm');
          if (!verified) {
            delete parsed.screenshotPngBase64; delete parsed.annotatedPngBase64;
            parsed.imageOmitted = true;
            parsed.imageOmittedReason = 'The image source could not be verified as the requested window.';
          }
        }
      }
      if (parsed.protocolVersion && parsed.protocolVersion !== '1.0') {
        return {
          schemaVersion: '1.0',
          protocolVersion: '1.0',
          requestId: request.requestId,
          success: false,
          errorCode: UiErrorCodes.VERSION_MISMATCH,
          errorMessage: `Host returned unsupported protocol version: ${parsed.protocolVersion}`,
        };
      }
      // Old/custom helpers must not silently ignore a scoped query and return a whole window.
      if (request.scopePath && parsed.success && (parsed.inspectionVersion ?? 0) < UI_INSPECTION_VERSIONS.PARENT_SCOPE)
        return { schemaVersion:'1.0', protocolVersion:'1.0', requestId:request.requestId, success:false,
          errorCode:UiErrorCodes.VERSION_MISMATCH, errorMessage:'scopePath requires inspectionVersion 5.', auditNotice:parsed.auditNotice };
      if ((request.query || request.readStates) && parsed.success && (parsed.inspectionVersion ?? 0) < UI_INSPECTION_VERSIONS.QUERY_AND_STATES) {
        return { schemaVersion: '1.0', protocolVersion: '1.0', requestId: request.requestId,
          success: false, errorCode: UiErrorCodes.VERSION_MISMATCH,
          errorMessage: 'Query/state inspection requires a v0.9 helper (inspectionVersion 2).', auditNotice: parsed.auditNotice };
      }
      // 旧 Helper 不认得 action 字段，会退化成一次只读取证并返回 success=true。
      // 那种结果不能当作操作已执行，必须在协议层按版本拒绝。
      const actionVersion = request.action === 'type' || (request.backgroundOnly && request.action === 'setValue') ? UI_INSPECTION_VERSIONS.PROTECTED_UI :
        request.action === 'setExpanded' ? UI_INSPECTION_VERSIONS.EXPAND_COLLAPSE : UI_INSPECTION_VERSIONS.ACTIONS;
      if (isUiAction(request.action) && parsed.success && (parsed.inspectionVersion ?? 0) < actionVersion) {
        return { schemaVersion: '1.0', protocolVersion: '1.0', requestId: request.requestId,
          success: false, errorCode: UiErrorCodes.VERSION_MISMATCH,
          errorMessage: `The ${request.action} action requires an inspectionVersion ${actionVersion} helper; this helper ignored the requested action.`,
          auditNotice: parsed.auditNotice };
      }
      return parsed;
    } catch (jsonErr) {
      return {
        schemaVersion: '1.0',
        protocolVersion: '1.0',
        requestId: request.requestId,
        success: false,
        errorCode: UiErrorCodes.HOST_ERROR,
        errorMessage: this.config.backgroundUi || request.backgroundOnly ? 'Invalid response from background UI helper.' :
          `Failed to parse host JSON output: ${(jsonErr as Error).message}. Output head: ${stdoutData.slice(0, 300)}`,
      };
    }
  }

  private async executeHost(
    request: UiInspectRequest & { requestId: string },
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<UiInspectResult> {
    if (this.shuttingDown || this.activeProcess) {
      return {
        schemaVersion: '1.0', protocolVersion: '1.0', requestId: request.requestId,
        success: false, errorCode: this.shuttingDown ? UiErrorCodes.SHUTDOWN : UiErrorCodes.BUSY,
        errorMessage: 'Helper unavailable: shutting down or previous helper exit is not confirmed.',
      };
    }
    let host: { command: string; args: string[] } | null = null;
    try {
      host = this.resolveHostCommand();
    } catch (cfgErr) {
      return {
        schemaVersion: '1.0',
        protocolVersion: '1.0',
        requestId: request.requestId,
        success: false,
        errorCode: UiErrorCodes.HOST_UNAVAILABLE,
        errorMessage: cfgErr instanceof Error ? cfgErr.message : String(cfgErr),
      };
    }

    if (!host) {
      return {
        schemaVersion: '1.0',
        protocolVersion: '1.0',
        requestId: request.requestId,
        success: false,
        errorCode: UiErrorCodes.HOST_UNAVAILABLE,
        errorMessage: 'WinCode.UIA.Host executable was not found.',
      };
    }

    const payload = JSON.stringify({
      schemaVersion: request.schemaVersion ?? '1.0',
      requestId: request.requestId,
      action: request.action === 'type' ? 'isolatedType' :
        request.backgroundOnly && request.action === 'setValue' ? 'boundSetValue' : request.action ?? 'inspect',
      query: request.query,
      scopePath: request.scopePath,
      readStates: request.readStates,
      backgroundOnly: request.backgroundOnly,
      processName: request.processName,
      titleContains: request.titleContains,
      maxWindows: request.maxWindows,
      pid: request.pid,
      hwnd: request.hwnd,
      // An older executable launched after a capability probe sees no screenshot or input action.
      capture: request.backgroundOnly ? 'none' : request.capture ?? 'none',
      windowCapture: request.backgroundOnly ? request.capture ?? 'none' : undefined,
      maxDepth: request.maxDepth ?? this.config.adapters.flaui?.maxDepth ?? UI_INSPECT_DEFAULTS.MAX_DEPTH,
      maxNodes: request.maxNodes ?? this.config.adapters.flaui?.maxNodes ?? UI_INSPECT_DEFAULTS.MAX_NODES,
      timeoutMs: timeoutMs,
      // 语义操作字段按 action 透传；未提供的字段不写入 payload，避免被下游当成显式条件。
      targetAutomationId: request.targetAutomationId,
      targetName: request.targetName,
      targetControlType: request.targetControlType,
      inputText: request.inputText,
      expanded: request.expanded,
      clearBefore: request.clearBefore,
    });

    let stdoutData = '';
    const stdoutDecoder = new StringDecoder('utf8');
    let outputExceeded = false;
    let stderrData = '';
    let childProc: ChildProcess | null = null;
    let timer: NodeJS.Timeout | null = null;
    let resourceId: string | null = null;
    let exited = false;
    let exitResolve: (() => void) | null = null;
    const exitPromise = new Promise<void>((r) => {
      exitResolve = r;
    });
    const markExited = () => {
      exited = true;
      if (this.activeProcess === childProc) {
        this.activeProcess = null;
        this.cleanupActive = null;
      }
      if (resourceId && this.resources) {
        this.resources.unregister(resourceId);
        resourceId = null;
      }
      if (exitResolve) {
        exitResolve();
        exitResolve = null;
      }
    };

    let killing: Promise<boolean> | null = null;
    const killHelperOnly = (): Promise<boolean> => {
      if (exited || !childProc) return Promise.resolve(exited);
      if (killing) return killing;
      const procToKill = childProc;
      killing = (async () => {
        try { await killProcessTree(procToKill); } catch { /* retain ownership */ }
        let cleanupTimer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([exitPromise, new Promise<void>(resolve => {
            cleanupTimer = setTimeout(resolve, 1500);
          })]);
        } finally { if (cleanupTimer) clearTimeout(cleanupTimer); }
        return exited;
      })().finally(() => { killing = null; });
      return killing;
    };

    const startedAt = performance.now();
    const runPromise = new Promise<UiInspectResult>((resolve, reject) => {
      try {
        const cwd = fs.existsSync(this.config.workspaceRoot)
          ? this.config.workspaceRoot
          : path.dirname(fileURLToPath(import.meta.url));

        childProc = spawn(host.command, host.args, {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, WINCODE_OWNER_PID: String(process.pid),
            WINCODE_ISOLATED_KEYBOARD: this.config.isolatedKeyboard && !this.config.backgroundUi ? '1' : '0',
            WINCODE_UI_WRITE_WINDOW: this.config.uiWriteWindow ? JSON.stringify(this.config.uiWriteWindow) : '',
            WINCODE_UI_SHORTCUT_WINDOW: this.config.backgroundUi && this.config.uiShortcutWindow ? JSON.stringify(this.config.uiShortcutWindow) : '' },
          cwd,
        });

        childProc.on('close', markExited);
        childProc.on('exit', markExited);

        this.activeProcess = childProc;
        this.cleanupActive = killHelperOnly;

        if (this.resources && childProc.pid) {
          resourceId = this.resources.registerProcess('FlaUiAdapter', childProc);
        }

        let totalBytes = 0;
        const maxBytes = UI_INSPECT_DEFAULTS.MAX_HOST_TRANSPORT_BYTES;

        childProc.stdout?.on('data', (chunk: Buffer) => {
          if (outputExceeded) return;
          totalBytes += chunk.byteLength;
          if (totalBytes > maxBytes) {
            // Stop retaining output immediately; process termination is asynchronous.
            outputExceeded = true;
            stdoutData = '';
            void killHelperOnly();
            reject(new Error(`Host stdout exceeded transport budget limit of ${maxBytes} bytes.`));
            return;
          }
          // A pipe chunk can split the UTF-8 bytes of one Chinese character.
          stdoutData += stdoutDecoder.write(chunk);
        });

        childProc.stderr?.on('data', (chunk: Buffer) => {
          if (stderrData.length < 64 * 1024) {
            stderrData += chunk.toString('utf8').slice(0, 64 * 1024 - stderrData.length);
          }
        });

        childProc.on('error', (err) => {
          if (!childProc?.pid) markExited();
          reject(err);
        });

        childProc.on('close', (code) => {
          markExited();
          if (outputExceeded) return;
          stdoutData += stdoutDecoder.end();
          if (signal?.aborted) {
            resolve({
              schemaVersion: '1.0',
              protocolVersion: '1.0',
              requestId: request.requestId,
              success: false,
              errorCode: UiErrorCodes.CANCELLED,
              errorMessage: 'UI inspection was cancelled.',
            });
            return;
          }
          if (!stdoutData.trim()) {
            resolve({
              schemaVersion: '1.0',
              protocolVersion: '1.0',
              requestId: request.requestId,
              success: false,
              errorCode: UiErrorCodes.HOST_ERROR,
              errorMessage: this.config.backgroundUi || request.backgroundOnly ? `Background helper exited with code ${code} without a response.` :
                `Host exited with code ${code} without output. Stderr: ${stderrData.slice(0, 500)}`,
            });
            return;
          }

          const parsed = this.parseHostResponse(stdoutData, request);
          const adapterWallMs = Math.max(0, Math.round(performance.now() - startedAt));
          if (parsed.timings && typeof parsed.timings.hostTotalMs === 'number') {
            parsed.timings = {
              ...parsed.timings,
              spawnAndIpcMs: Math.max(0, adapterWallMs - parsed.timings.hostTotalMs),
              adapterWallMs,
            };
          } else if (parsed.success) {
            parsed.timings = {
              ...(parsed.timings ?? {}),
              adapterWallMs,
            };
          }
          resolve(parsed);
        });

        // Write request payload to stdin
        childProc.stdin?.on('error', reject); // Early helper exit may otherwise raise an unhandled EPIPE.
        childProc.stdin?.write(payload, 'utf8');
        childProc.stdin?.end();
      } catch (spawnErr) {
        markExited();
        reject(spawnErr);
      }
    });

    const abortHandler = () => {
      void killHelperOnly();
    };

    if (signal) {
      signal.addEventListener('abort', abortHandler, { once: true });
    }

    const timeoutPromise = new Promise<UiInspectResult>((_, reject) => {
      timer = setTimeout(() => {
        reject(new TimeoutError('FlaUiAdapter', timeoutMs));
      }, timeoutMs);
      timer.unref?.();
    });

    try {
      return await Promise.race([runPromise, timeoutPromise]);
    } catch (err) {
      await killHelperOnly();
      const isCancelled = signal?.aborted || err instanceof AbortError;
      const isTimeout = err instanceof TimeoutError;
      const isPayloadTooLarge = String(err).includes('transport budget limit');
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = {
        at: new Date().toISOString(),
        reason: isCancelled ? 'cancelled' : isTimeout ? 'timeout' : 'error',
        message: msg,
        recoverable: true,
      };

      let errorCode: string = UiErrorCodes.HOST_ERROR;
      if (isCancelled) errorCode = UiErrorCodes.CANCELLED;
      else if (isTimeout) errorCode = UiErrorCodes.TIMEOUT;
      else if (isPayloadTooLarge) errorCode = UiErrorCodes.PAYLOAD_TOO_LARGE;

      return {
        schemaVersion: '1.0',
        protocolVersion: '1.0',
        requestId: request.requestId,
        success: false,
        errorCode,
        errorMessage: isCancelled ? 'UI inspection was cancelled.' : msg,
      };
    } finally {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', abortHandler);
      if (!exited && !(await killHelperOnly())) {
        // Retain the PID/resource registration. New calls fail BUSY until exit.
        throw new Error('Helper cleanup timed out; process remains tracked and new helper calls are blocked.');
      }
    }
  }

  async dispose(): Promise<void> {
    this.shuttingDown = true;
    if (this.cleanupActive && !(await this.cleanupActive())) {
      this.lastError = { at: new Date().toISOString(), reason: 'error', recoverable: true,
        message: 'Helper cleanup timed out during shutdown; exit is not confirmed.' };
      throw new Error('Helper cleanup timed out during shutdown; exit is not confirmed.');
    }
  }
}
