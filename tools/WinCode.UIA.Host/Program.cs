using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Reflection;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using FlaUI.Core;
using FlaUI.Core.AutomationElements;
using FlaUI.Core.Definitions;
using FlaUI.UIA3;
using Uia = Interop.UIAutomationClient;
using WinCode.Native;

using static WinCode.UIA.Host.NativeWindows;
using static WinCode.UIA.Host.WindowResolver;
using static WinCode.UIA.Host.WindowCapture;
using static WinCode.UIA.Host.UiTreeReader;
using static WinCode.UIA.Host.HostJson;

namespace WinCode.UIA.Host;

public static class Program
{
    private static readonly Stopwatch HostTimer = Stopwatch.StartNew();
    private static UiAudit? currentAudit;
    private static bool indicatorDisplayed;
    private static bool desktopNotice;
    private static string? desktopMessage;
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int MessageBox(IntPtr owner, string text, string title, uint flags);

    public static void Main(string[] args)
    {
        if (args.FirstOrDefault() == "--move-to-trash") {
            Console.OutputEncoding = new UTF8Encoding(false);
            try {
                using var guard = OwnerProcessGuard.Attach();
                TrashFileMove.Run(args, guard?.Token ?? CancellationToken.None);
                Console.WriteLine("MOVED");
            } catch (Exception error) {
                Console.Error.WriteLine(error.Message);
                Environment.ExitCode = 1;
            }
            return;
        }
        try
        {
            SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        }
        catch { /* Fallback on older OS versions */ }

        Console.InputEncoding = Encoding.UTF8;
        Console.OutputEncoding = new UTF8Encoding(false);

        InspectRequest? request = null;
        OwnerProcessGuard? owner = null;
        try
        {
            owner = OwnerProcessGuard.Attach();
            desktopNotice = args.Contains("--desktop-notice");
            if (args.Contains("--audit-check"))
            {
                // Directory override is read-only and only available to the explicit checker.
                int directoryIndex = Array.IndexOf(args, "--audit-directory");
                var directory = directoryIndex >= 0 && directoryIndex + 1 < args.Length ? args[directoryIndex + 1] : null;
                WriteSuccessResponse(null, new InspectResponse { Success = true, Action = "auditCheck", AuditNotice = UiAudit.Check(directory) });
                return;
            }
            var input = Console.In.ReadToEnd();
            if (string.IsNullOrWhiteSpace(input))
            {
                WriteErrorResponse(null, "EMPTY_INPUT", "No input received via stdin.");
                return;
            }

            request = JsonSerializer.Deserialize<InspectRequest>(input, JsonOptions);
            if (request == null)
            {
                WriteErrorResponse(null, "INVALID_JSON", "Failed to parse input JSON.");
                return;
            }

            if (request.Action == "boundSetValue") {
                if (!request.BackgroundOnly) {
                    WriteErrorResponse(request.RequestId, "UI_WRITE_TARGET_DENIED", "A bound write requires background mode.");
                    return;
                }
                request.Action = "setValue";
            }
            if (request.Action is "type" or "isolatedType") {
                if (request.BackgroundOnly || Environment.GetEnvironmentVariable("WINCODE_ISOLATED_KEYBOARD") != "1") {
                    WriteErrorResponse(request.RequestId, "UI_KEYBOARD_DISABLED", "Global keyboard input is disabled for this connection.");
                    return;
                }
                request.Action = "type";
            }
            if (request.BackgroundOnly && request.WindowCapture != null) request.Capture = request.WindowCapture;
            if (request.Action == "health" || request.Action == "ping")
            {
                WriteSuccessResponse(request.RequestId, new InspectResponse
                {
                    SchemaVersion = "1.0",
                    RequestId = request.RequestId,
                    Success = true,
                    Action = request.Action,
                    Status = "healthy"
                });
                return;
            }

            if (request.Action == "listWindows")
            {
                currentAudit = UiAudit.Start(request.Pid, request.Hwnd, "none", "listWindows");
                using var notice = RecordingIndicator.Show();
                indicatorDisplayed = true;
                WriteSuccessResponse(request.RequestId, ListWindows(request));
                return;
            }

            if (request.BackgroundOnly) {
                if (request.Action is not (null or "inspect" or "setValue" or "wpfShortcut")) {
                    WriteErrorResponse(request.RequestId, "UI_BACKGROUND_ONLY", "Background UI permits inspection, authorized ValuePattern writes and declared WPF shortcuts.");
                    return;
                }
                if (request.Pid <= 0 || string.IsNullOrWhiteSpace(request.Hwnd)) {
                    WriteErrorResponse(request.RequestId, "INVALID_ARGUMENT", "backgroundOnly requires explicit pid and hwnd.");
                    return;
                }
            }
            if (!UiScopeResolver.Valid(request)) {
                WriteErrorResponse(request.RequestId, "INVALID_ARGUMENT", "Invalid scopePath; supported for inspect and setExpanded only.");
                return;
            }

            if (UiActionExecutor.IsAction(request.Action))
            {
                // 破坏性操作：定位条件必须先成立，且审计记录在任何目标读写之前落盘。
                if (!UiActionExecutor.ValidActionRequest(request))
                {
                    WriteErrorResponse(request.RequestId, "INVALID_ARGUMENT",
                        "Action requires at least one target selector (targetAutomationId/targetName/targetControlType), " +
                        "a resolvable pid or hwnd, and an inputText of at most 4096 characters.");
                    return;
                }
                var actionTimeoutMs = request.TimeoutMs is > 0 ? request.TimeoutMs.Value : 10000;
                currentAudit = UiAudit.Start(request.Pid, request.Hwnd, "none", request.Action!);
                using var actionCts = CancellationTokenSource.CreateLinkedTokenSource(owner?.Token ?? CancellationToken.None);
                actionCts.CancelAfter(actionTimeoutMs);
                using var actionNotice = RecordingIndicator.Show();
                indicatorDisplayed = true;
                WriteSuccessResponse(request.RequestId, UiActionExecutor.Execute(request, actionCts.Token));
                return;
            }

            if (request.Pid <= 0 && string.IsNullOrWhiteSpace(request.Hwnd))
            {
                WriteErrorResponse(request.RequestId, "INVALID_ARGUMENT", "Either 'pid' or 'hwnd' must be provided.");
                return;
            }
            if (!ValidQuery(request.Query)) {
                WriteErrorResponse(request.RequestId, "INVALID_ARGUMENT", "Invalid query filters or budgets.");
                return;
            }
            var timeoutMs = request.TimeoutMs is > 0 ? request.TimeoutMs.Value : 10000;
            currentAudit = UiAudit.Start(request.Pid, request.Hwnd, request.Capture, "inspect");
            using var cts = CancellationTokenSource.CreateLinkedTokenSource(owner?.Token ?? CancellationToken.None);
            cts.CancelAfter(timeoutMs);
            using var recordingNotice = RecordingIndicator.Show();
            indicatorDisplayed = true;

            var result = ExecuteInspect(request, cts.Token, timeoutMs);
            WriteSuccessResponse(request.RequestId, result);
        }
        catch (JsonException)
        {
            WriteErrorResponse(request?.RequestId, "INVALID_ARGUMENT", "Invalid JSON request or selector shape.");
        }
        catch (AuditException error)
        {
            WriteSuccessResponse(request?.RequestId, new InspectResponse { Success = false,
                ErrorCode = error.Code, ErrorMessage = error.Message, AuditNotice = error.Notice });
        }
        catch (OperationCanceledException)
        {
            WriteErrorResponse(request?.RequestId, "TIMEOUT", "UI inspection timed out.");
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[WinCode.UIA.Host] Unhandled exception: {ex}");
            WriteErrorResponse(request?.RequestId, "HOST_ERROR", ex.Message);
        }
        finally
        {
            currentAudit?.Dispose();
            // All recording indicators have left their scopes before a desktop cleanup prompt.
            if (desktopNotice && desktopMessage != null)
                MessageBox(IntPtr.Zero, desktopMessage, "WinCode 日志清理提醒", 0x40);
            owner?.Dispose();
        }
    }

    private static InspectResponse ExecuteInspect(InspectRequest request, CancellationToken ct, int timeoutMs)
    {
        var requestTimer = Stopwatch.StartNew();
        var phaseTimer = Stopwatch.StartNew();
        var targetHwnd = ResolveTargetWindow(request, out var resolvedPid, out var candidateWindows, out var resolveError);
        if (targetHwnd == IntPtr.Zero)
        {
            return new InspectResponse
            {
                SchemaVersion = "1.0",
                RequestId = request.RequestId,
                Success = false,
                ErrorCode = resolveError ?? "WINDOW_NOT_FOUND",
                ErrorMessage = $"Could not resolve target window for PID {request.Pid} / HWND {request.Hwnd}.",
                CandidateWindows = candidateWindows
            };
        }

        if (IsIconic(targetHwnd))
        {
            return new InspectResponse
            {
                SchemaVersion = "1.0",
                RequestId = request.RequestId,
                Success = false,
                ErrorCode = "WINDOW_MINIMIZED",
                ErrorMessage = "Target window is minimized and cannot be captured."
            };
        }

        var captureRect = GetWindowPhysicalRect(targetHwnd);
        if (captureRect.Width <= 0 || captureRect.Height <= 0)
        {
            return new InspectResponse
            {
                SchemaVersion = "1.0",
                RequestId = request.RequestId,
                Success = false,
                ErrorCode = "WINDOW_EMPTY_BOUNDS",
                ErrorMessage = "Target window has empty or zero bounds."
            };
        }

        var captureOrigin = new RectDto(captureRect.Left, captureRect.Top, captureRect.Width, captureRect.Height);
        var framework = DetectWindowFramework(targetHwnd);

        using var automation = new UIA3Automation();
        var nativeAutomation = automation.NativeAutomation;
        var rootNative = nativeAutomation.ElementFromHandle(targetHwnd);
        if (rootNative == null)
        {
            return new InspectResponse
            {
                SchemaVersion = "1.0",
                RequestId = request.RequestId,
                Success = false,
                ErrorCode = "UIA_ELEMENT_NOT_AVAILABLE",
                ErrorMessage = "Unable to create UIA AutomationElement from target window handle."
            };
        }

        var maxDepth = request.MaxDepth is > 0 ? request.MaxDepth.Value : 6;
        var maxNodes = request.MaxNodes is > 0 ? request.MaxNodes.Value : 300;
        var windowResolveMs = (int)phaseTimer.ElapsedMilliseconds;

        TraversalContext NewContext() => new()
        {
            MaxDepth = maxDepth,
            MaxNodes = maxNodes,
            CaptureOrigin = captureOrigin,
            CancellationToken = ct,
            ReadStates = request.ReadStates
        };
        var context = NewContext();

        var nativeWalker = nativeAutomation.ControlViewWalker;
        var notSupported = nativeAutomation.ReservedNotSupportedValue;
        var searchElapsed = Stopwatch.StartNew();
        var scopedRoot = UiScopeResolver.ResolveCached(rootNative, nativeAutomation, nativeWalker, request.ScopePath, searchElapsed, ct, out var scopeResult);
        if (scopedRoot == null)
            return UiScopeResolver.Failed(request, scopeResult!, resolvedPid > 0 ? resolvedPid : request.Pid, $"0x{targetHwnd.ToInt64():X}");
        var readCache = CreateReadCacheRequest(nativeAutomation, request.ReadStates);
        QueryResultDto? queryResult = null;
        Uia.IUIAutomationElement? selected = scopedRoot;
        if (request.Query is { } query) {
            var queryCache = CreateQueryCacheRequest(nativeAutomation, query);
            Uia.IUIAutomationElement? cachedSearchRoot = null;
            try { cachedSearchRoot = scopedRoot.BuildUpdatedCache(queryCache); }
            catch (OperationCanceledException) { throw; }
            catch { /* fallback below */ }
            var search = new BoundedUiSearch<Uia.IUIAutomationElement>();
            if (cachedSearchRoot != null)
            {
                search.Run(cachedSearchRoot,
                    el => nativeWalker.GetFirstChildElementBuildCache(el, queryCache),
                    el => nativeWalker.GetNextSiblingElementBuildCache(el, queryCache),
                    el => MatchesCachedQuery(el, query, notSupported), query.MaxSearchNodes ?? 1000, query.MaxMatches ?? 10, ct,
                    milliseconds: request.ScopePath == null ? 2000 : UiScopeResolver.Remaining(searchElapsed));
            }
            else
            {
                search.Run(scopedRoot,
                    nativeWalker.GetFirstChildElement,
                    nativeWalker.GetNextSiblingElement,
                    el => MatchesQuery(automation.WrapNativeElement(el), query), query.MaxSearchNodes ?? 1000, query.MaxMatches ?? 10, ct,
                    milliseconds: request.ScopePath == null ? 2000 : UiScopeResolver.Remaining(searchElapsed));
            }
            queryResult = new QueryResultDto {
                SearchComplete = search.Complete, VisitedNodes = search.Visited, Reason = search.Reason,
                Status = search.Matches.Count > 1 ? "ambiguous" : !search.Complete ? "incomplete" : search.Matches.Count == 0 ? "not-found" : "unique"
            };
            int candidateId = 0;
            foreach (var match in search.Matches)
            {
                try
                {
                    var cachedMatch = match.BuildUpdatedCache(readCache);
                    queryResult.Matches.Add(ReadCachedElementProperties(cachedMatch, notSupported, ++candidateId, null, captureOrigin, request.ReadStates));
                }
                catch (OperationCanceledException) { throw; }
                catch
                {
                    queryResult.Matches.Add(ReadElementProperties(automation.WrapNativeElement(match), ++candidateId, null, captureOrigin, request.ReadStates));
                }
            }
            // No guess from the first hit: uniqueness requires a complete bounded search.
            selected = search.Complete && search.Matches.Count == 1 ? search.Matches[0] : null;
        }
        var scopeAndSearchMs = (int)searchElapsed.ElapsedMilliseconds;

        UiNodeDto? RunTraversal(Uia.IUIAutomationElement target, TraversalContext ctx)
        {
            Uia.IUIAutomationElement? cachedRoot = null;
            try { cachedRoot = target.BuildUpdatedCache(readCache); }
            catch (OperationCanceledException) { throw; }
            catch { /* fallback to uncached FlaUI traversal */ }
            return cachedRoot != null
                ? TraverseElementCached(cachedRoot, nativeWalker, readCache, notSupported, null, 1, ctx)
                : TraverseElement(automation.WrapNativeElement(target), automation.TreeWalkerFactory.GetControlViewWalker(), null, 1, ctx);
        }

        phaseTimer.Restart();
        var rootNode = selected == null ? null : RunTraversal(selected, context);

        string? providerDiagnostic = null;
        if (selected != null && request.Query == null && request.ScopePath == null &&
            framework.FrameworkHint is "cef-chromium" or "webview2" &&
            framework.RenderWidgetHostHwnd != IntPtr.Zero &&
            NeedsChromiumAxWakeup(rootNode, context))
        {
            // Read-only probe on Chrome_RenderWidgetHostHWND to let Chromium lazily materialize AXTree.
            if (timeoutMs - requestTimer.ElapsedMilliseconds >= 250)
            {
                try
                {
                    var renderHost = nativeAutomation.ElementFromHandle(framework.RenderWidgetHostHwnd);
                    if (renderHost != null) _ = nativeWalker.GetFirstChildElement(renderHost);
                }
                catch (OperationCanceledException) { throw; }
                catch { /* ignore provider probe errors */ }

                for (int attempt = 0; attempt < 2; attempt++)
                {
                    if (timeoutMs - requestTimer.ElapsedMilliseconds < 150) break;
                    if (ct.WaitHandle.WaitOne(120)) ct.ThrowIfCancellationRequested();
                    var retryContext = NewContext();
                    var retryNode = RunTraversal(selected, retryContext);
                    if (retryNode != null && retryContext.TotalCount > context.TotalCount)
                    {
                        rootNode = retryNode;
                        context = retryContext;
                        providerDiagnostic = "chromium-axtree-awakened";
                        break;
                    }
                }
            }
            providerDiagnostic ??= "chromium-axtree-empty-or-disabled";
        }

        ct.ThrowIfCancellationRequested();
        if (rootNode != null)
        {
            // Reserve room for the response envelope; annotate only retained nodes.
            EnforceTreeJsonBudget(rootNode, MaxTextJsonBytes - 8 * 1024 -
                (queryResult == null ? 0 : JsonSerializer.SerializeToUtf8Bytes(queryResult, JsonOptions).Length), context);
        }
        var treeReadMs = (int)phaseTimer.ElapsedMilliseconds;

        var captureMode = (request.Capture ?? "none").ToLowerInvariant();
        string? screenshotBase64 = null;
        string? annotatedBase64 = null;
        string? captureMethod = null;
        CaptureQualityResult? captureQuality = null;
        int? imageWidth = null;
        int? imageHeight = null;
        double? imageScale = null;
        bool? imageOmitted = null;
        string? imageOmittedReason = null;
        var captureMs = 0;

        if (captureMode is "original" or "annotated")
        {
            phaseTimer.Restart();
            var capture = CaptureWindowArea(targetHwnd, captureRect, request.BackgroundOnly);
            if (capture.Bitmap != null)
            {
                using var rawBitmap = capture.Bitmap;
                captureMethod = capture.Method;
                // Sample before labels can make a blank raw image appear informative.
                captureQuality = CaptureQuality.Inspect(rawBitmap, ct);
                if (captureMode == "original")
                {
                    var (b64, w, h, scale, omitted, reason) = ProcessImageWithBudget(rawBitmap);
                    screenshotBase64 = b64;
                    imageWidth = w;
                    imageHeight = h;
                    imageScale = scale;
                    imageOmitted = omitted ? true : null;
                    imageOmittedReason = reason;
                }
                else if (captureMode == "annotated")
                {
                    // A request returns either original or annotated, never both. Annotate in
                    // place instead of retaining a second full-resolution bitmap (4 bytes/pixel).
                    DrawAnnotations(rawBitmap, context.CollectedNodes, captureOrigin);
                    var (b64, w, h, scale, omitted, reason) = ProcessImageWithBudget(rawBitmap);
                    annotatedBase64 = b64;
                    imageWidth = w;
                    imageHeight = h;
                    imageScale = scale;
                    imageOmitted = omitted ? true : null;
                    imageOmittedReason = reason;
                }
            }
            else
            {
                imageOmitted = true;
                imageOmittedReason = capture.Reason ?? (request.BackgroundOnly
                    ? "Window capture failed; screen fallback disabled by backgroundOnly."
                    : "Window capture failed.");
            }
            captureMs = (int)phaseTimer.ElapsedMilliseconds;
        }

        ct.ThrowIfCancellationRequested();
        return new InspectResponse
        {
            SchemaVersion = "1.0",
            ProtocolVersion = "1.0",
            RequestId = request.RequestId,
            Success = true,
            ScopeResult = scopeResult,
            Pid = resolvedPid > 0 ? resolvedPid : request.Pid,
            Hwnd = $"0x{targetHwnd.ToInt64():X}",
            CaptureOrigin = captureOrigin,
            CaptureMethod = captureMethod,
            CaptureQuality = captureQuality,
            BackgroundOnly = request.BackgroundOnly,
            ImageWidth = imageWidth,
            ImageHeight = imageHeight,
            ImageScale = imageScale,
            ImageOmitted = imageOmitted,
            ImageOmittedReason = imageOmittedReason,
            QueryResult = queryResult,
            TreeComplete = rootNode != null ? !context.Truncated && context.TraversalErrors == 0 : null,
            TraversalErrors = context.TraversalErrors,
            PropertyIssueCount = context.CollectedNodes.Sum(n => n.PropertyIssues?.Count ?? 0),
            Tree = rootNode,
            TotalNodes = context.TotalCount,
            MaxDepthReached = context.MaxDepthReached,
            Truncated = context.Truncated,
            TruncateReason = context.TruncateReason,
            ScreenshotPngBase64 = screenshotBase64,
            AnnotatedPngBase64 = annotatedBase64,
            FrameworkHint = framework.FrameworkHint,
            ProviderDiagnostic = providerDiagnostic,
            Timings = new UiTimingsDto
            {
                WindowResolveMs = windowResolveMs,
                ScopeAndSearchMs = scopeAndSearchMs,
                TreeReadMs = treeReadMs,
                CaptureMs = captureMs
            }
        };
    }

    private static bool NeedsChromiumAxWakeup(UiNodeDto? rootNode, TraversalContext context)
    {
        if (rootNode == null) return false;
        if (context.TotalCount <= 2) return true;
        return IsEmptyDocumentChain(rootNode);
    }

    private static bool IsEmptyDocumentChain(UiNodeDto node)
    {
        if (string.Equals(node.ControlType, "Document", StringComparison.Ordinal))
            return node.Children.Count == 0;
        return node.Children.Count == 1 && IsEmptyDocumentChain(node.Children[0]);
    }

    private static void WriteSuccessResponse(string? requestId, InspectResponse response)
    {
        if (currentAudit != null)
        {
            var audit = currentAudit;
            currentAudit = null;
            try { response.AuditNotice = audit.Finish(response.Success, response.ErrorCode, indicatorDisplayed); }
            catch (AuditException error) { response.Success = false; response.ErrorCode = error.Code;
                response.ErrorMessage = error.Message; response.AuditNotice = error.Notice; }
        }
        // OS high-water RSS through response preparation, not a hard process memory limit.
        using (var process = Process.GetCurrentProcess()) response.HelperPeakWorkingSetBytes = process.PeakWorkingSet64;
        response.Timings ??= new UiTimingsDto();
        response.Timings.HostTotalMs = (int)HostTimer.ElapsedMilliseconds;
        var json = JsonSerializer.Serialize(response, JsonOptions);
        Console.WriteLine(json);
        Console.Out.Flush();
        // MCP never sets this command-line flag. A desktop wrapper opts in explicitly;
        // cooldown lives in the audit state, and the dialog contains no collected UI content.
        if (desktopNotice && response.AuditNotice?.Message is string message) desktopMessage = message;
    }

    private static void WriteErrorResponse(string? requestId, string errorCode, string errorMessage)
    {
        var response = new InspectResponse
        {
            SchemaVersion = "1.0",
            RequestId = requestId,
            Success = false,
            ErrorCode = errorCode,
            ErrorMessage = errorMessage
        };
        WriteSuccessResponse(requestId, response);
    }

}
