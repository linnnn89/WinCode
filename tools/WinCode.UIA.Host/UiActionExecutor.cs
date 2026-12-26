using System.Diagnostics;
using System.Text.Json;
using FlaUI.Core;
using FlaUI.Core.AutomationElements;
using FlaUI.Core.Input;
using FlaUI.Core.WindowsAPI;
using FlaUI.Core.Definitions;
using FlaUI.UIA3;
using Uia = Interop.UIAutomationClient;
using static WinCode.UIA.Host.WindowResolver;

namespace WinCode.UIA.Host;

/// <summary>
/// 语义化 UI 操作：先用有界搜索取得唯一目标控件，再只用 UIA 控件模式或键盘输入操作它。
/// 不做坐标鼠标模拟，不激活或还原目标窗口；无法确认键盘焦点落在目标控件时拒绝输入，
/// 避免把调用方文本送进未知窗口。成功只代表调用被接受，不代表应用已产生预期副作用。
/// </summary>
internal static class UiActionExecutor
{
    private const int MaxSearchNodes = 2000;
    /// <summary>只需要区分 0/1/多个；命中多个即视为歧义，不继续扩大搜索。</summary>
    private const int MaxMatches = 2;
    private const int FocusWaitMs = 500;
    private const int FocusPollMs = 20;
    private const int MaxInputLength = 4096;
    private const int MaxMessageLength = 200;
    internal const string WpfShortcutClass = "WinCode.WpfBackgroundShortcut.v1";

    internal static bool IsAction(string? action) => action is "click" or "type" or "setValue" or "setExpanded" or "wpfShortcut";

    /// <summary>协议层前置校验：定位条件组合、字段形状与输入文本长度必须先成立。</summary>
    internal static bool ValidActionRequest(InspectRequest request)
    {
        if (request.Pid <= 0 && string.IsNullOrWhiteSpace(request.Hwnd)) return false;
        var selectors = new[] { request.TargetAutomationId, request.TargetName, request.TargetControlType };
        if (!selectors.Any(value => value != null)) return false;
        if (selectors.Any(value => value != null && !ValidSelector(value!))) return false;
        return request.Action switch
        {
            "click" => request.InputText == null,
            "wpfShortcut" => request.BackgroundOnly && request.Pid > 0 && !string.IsNullOrWhiteSpace(request.Hwnd) &&
                request.TargetAutomationId != null && request.TargetName == null && request.TargetControlType == null &&
                request.InputText == null && !request.ClearBefore && request.Expanded == null,
            "setExpanded" => request.InputText == null && !request.ClearBefore && request.Expanded != null,
            "type" => request.InputText is { Length: > 0 and <= MaxInputLength },
            "setValue" => !request.ClearBefore && request.InputText is { Length: <= MaxInputLength },
            _ => false,
        };
    }

    private static bool ValidSelector(string value) =>
        !string.IsNullOrWhiteSpace(value) && value.Length <= 256 && !value.Any(character => character < 32);

    internal static InspectResponse Execute(InspectRequest request, CancellationToken cancellationToken)
    {
        var resolveTimer = Stopwatch.StartNew();
        var targetHwnd = ResolveTargetWindow(request, out var resolvedPid, out var candidateWindows, out var resolveError);
        if (targetHwnd == IntPtr.Zero)
            return Failed(request, resolveError ?? "WINDOW_NOT_FOUND",
                $"Could not resolve target window for PID {request.Pid} / HWND {request.Hwnd}.", candidateWindows);

        using var automation = new UIA3Automation();
        // Windows normally focuses a control before Invoke or SetValue. Shared-desktop calls must bypass that step.
        if (request.BackgroundOnly) automation.NativeAutomation2.AutoSetFocus = 0;
        var nativeAutomation = automation.NativeAutomation;
        var rootNative = nativeAutomation.ElementFromHandle(targetHwnd);
        if (rootNative == null)
            return Failed(request, "UIA_ELEMENT_NOT_AVAILABLE",
                "Unable to create UIA AutomationElement from target window handle.");
        var windowResolveMs = (int)resolveTimer.ElapsedMilliseconds;

        var identity = new ResolvedWindow(resolvedPid > 0 ? resolvedPid : request.Pid, $"0x{targetHwnd.ToInt64():X}");
        var query = new UiQueryDto
        {
            AutomationId = request.TargetAutomationId,
            Name = request.TargetName,
            ControlType = request.TargetControlType,
        };
        var nativeWalker = nativeAutomation.ControlViewWalker;
        var notSupported = nativeAutomation.ReservedNotSupportedValue;
        var elapsed = Stopwatch.StartNew();
        var scopedRoot = UiScopeResolver.ResolveCached(rootNative, nativeAutomation, nativeWalker, request.ScopePath, elapsed, cancellationToken, out var scopeResult);
        if (scopedRoot == null)
            return UiScopeResolver.Failed(request, scopeResult!, identity.Pid, identity.Hwnd);
        var queryCache = UiTreeReader.CreateQueryCacheRequest(nativeAutomation, query);
        Uia.IUIAutomationElement? cachedScopeRoot = null;
        try { cachedScopeRoot = scopedRoot.BuildUpdatedCache(queryCache); }
        catch (OperationCanceledException) { throw; }
        catch { /* fallback below */ }
        var search = new BoundedUiSearch<Uia.IUIAutomationElement>();
        if (cachedScopeRoot != null)
        {
            search.Run(cachedScopeRoot,
                el => nativeWalker.GetFirstChildElementBuildCache(el, queryCache),
                el => nativeWalker.GetNextSiblingElementBuildCache(el, queryCache),
                el => UiTreeReader.MatchesCachedQuery(el, query, notSupported), MaxSearchNodes, MaxMatches, cancellationToken,
                milliseconds: request.ScopePath == null ? 2000 : UiScopeResolver.Remaining(elapsed));
        }
        else
        {
            search.Run(scopedRoot,
                nativeWalker.GetFirstChildElement,
                nativeWalker.GetNextSiblingElement,
                el => UiTreeReader.MatchesQuery(automation.WrapNativeElement(el), query), MaxSearchNodes, MaxMatches, cancellationToken,
                milliseconds: request.ScopePath == null ? 2000 : UiScopeResolver.Remaining(elapsed));
        }
        var scopeAndSearchMs = (int)elapsed.ElapsedMilliseconds;

        InspectResponse WithScope(InspectResponse response)
        {
            response.ScopeResult = scopeResult;
            response.Timings = new UiTimingsDto { WindowResolveMs = windowResolveMs, ScopeAndSearchMs = scopeAndSearchMs };
            return response;
        }

        if (search.Matches.Count > 1)
            return WithScope(Failed(request, "TARGET_AMBIGUOUS",
                "Selector matched multiple controls; only a unique target may be acted on.", identity));
        if (!search.Complete)
            return WithScope(Failed(request, "TARGET_SEARCH_INCOMPLETE",
                $"Target search stopped early ({search.Reason ?? "unknown"}); uniqueness is unproven.", identity));
        if (search.Matches.Count == 0)
            return WithScope(Failed(request, "TARGET_NOT_FOUND", "No control in the selected scope matched the selector.", identity));

        var targetNative = search.Matches[0];
        var target = automation.WrapNativeElement(targetNative);
        var evidence = DescribeCached(targetNative, target, nativeAutomation, notSupported);
        cancellationToken.ThrowIfCancellationRequested();

        return WithScope(request.Action switch
        {
            "wpfShortcut" => RequestWpfShortcut(request, target, targetHwnd, evidence, identity, cancellationToken),
            "click" when evidence.ClassName == WpfShortcutClass => Failed(request, "UI_WRITE_TARGET_DENIED",
                "This shortcut requires a shortcut window binding.", identity, evidence),
            "click" => Click(request, target, evidence, identity),
            "type" => Type(request, automation, target, targetHwnd, evidence, identity, cancellationToken),
            "setValue" => SetValue(request, target, targetHwnd, evidence, identity),
            "setExpanded" => SetExpanded(request, target, evidence, identity),
            _ => Failed(request, "UNKNOWN_ACTION", $"Unknown action: {request.Action}", identity),
        });
    }

    private static InspectResponse SetExpanded(InspectRequest request, AutomationElement target, UiTargetDto evidence, ResolvedWindow identity)
    {
        if (evidence.IsEnabled == false)
            return Failed(request, "TARGET_DISABLED", "Target is disabled; no navigation was attempted.", identity, evidence);
        // Semantic expansion does not consume geometry or class metadata. Retain those gaps in ActionTarget.
        if (evidence.IsEnabled != true || evidence.PropertyIssues?.Any(issue =>
            issue.Split(':')[0] is not ("className" or "bounds" or "isOffscreen")) == true)
            return Failed(request, "TARGET_EVIDENCE_INCOMPLETE", "Required target identity or enabled-state evidence is unavailable; inspect the reported property issues before navigation. No action was attempted.", identity, evidence);
        if (!target.Patterns.ExpandCollapse.TryGetPattern(out var pattern))
            return Failed(request, "NO_EXPAND_COLLAPSE_PATTERN", "Target has no ExpandCollapsePattern; no click fallback was attempted.", identity, evidence);
        var state = pattern.ExpandCollapseState.Value;
        if (state != ExpandCollapseState.Expanded && state != ExpandCollapseState.Collapsed)
            return Failed(request, "EXPAND_STATE_UNSUPPORTED", "Only an observed Expanded or Collapsed state permits navigation.", identity, evidence);
        var expanded = request.Expanded == true;
        if ((state == ExpandCollapseState.Expanded) == expanded)
            return Succeeded(request, evidence, identity, "ExpandCollapsePattern:no-op", expanded ? "already-expanded" : "already-collapsed");
        return RunPattern(request, evidence, identity, expanded ? "ExpandCollapsePattern.Expand" : "ExpandCollapsePattern.Collapse",
            expanded ? "expand-requested" : "collapse-requested", () => { if (expanded) pattern.Expand(); else pattern.Collapse(); });
    }

    private static InspectResponse Click(InspectRequest request, AutomationElement target, UiTargetDto evidence, ResolvedWindow identity)
    {
        if (Disabled(target))
            return Failed(request, "TARGET_DISABLED", "Target control is disabled; no click pattern was invoked.", identity, evidence);
        if (target.Patterns.Invoke.TryGetPattern(out var invoke))
            return RunPattern(request, evidence, identity, "InvokePattern", "clicked", () => invoke.Invoke());
        if (target.Patterns.Toggle.TryGetPattern(out var toggle))
            return RunPattern(request, evidence, identity, "TogglePattern", "toggled", () => toggle.Toggle());
        if (target.Patterns.SelectionItem.TryGetPattern(out var selection))
            return RunPattern(request, evidence, identity, "SelectionItemPattern", "selected", () => selection.Select());
        // 坐标鼠标模拟被有意排除：它会移动真实指针、可能激活目标窗口，且无法证明命中了同一个控件。
        return Failed(request, "NO_CLICK_PATTERN",
            "Target control exposes none of Invoke, Toggle or SelectionItem; coordinate mouse simulation is not supported.",
            identity, evidence);
    }

    private static InspectResponse Type(InspectRequest request, UIA3Automation automation, AutomationElement target,
        IntPtr targetHwnd, UiTargetDto evidence, ResolvedWindow identity, CancellationToken cancellationToken)
    {
        if (Disabled(target))
            return Failed(request, "TARGET_DISABLED", "Target control is disabled; no text was sent.", identity, evidence);
        var window = NativeWindows.GetAncestor(targetHwnd, NativeWindows.GA_ROOT);
        bool InForeground() => window != IntPtr.Zero && NativeWindows.GetForegroundWindow() == window;
        bool HasTargetFocus()
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (!InForeground()) return false;
            try
            {
                var focused = automation.FocusedElement();
                return focused != null && automation.Compare(target, focused) && InForeground();
            }
            catch (OperationCanceledException) { throw; }
            catch { return false; }
        }
        if (!FocusConfirmed(target, InForeground, HasTargetFocus, cancellationToken))
            return Failed(request, "FOCUS_FAILED",
                "Keyboard focus could not be confirmed on the target control; no text was sent.",
                identity, evidence);

        var text = request.InputText!;
        try
        {
            InspectResponse FocusLost() => Failed(request, "FOCUS_FAILED",
                "Keyboard focus changed. Input stopped. Inspect the target for partial changes before retrying.", identity, evidence);
            if (request.ClearBefore)
            {
                if (!HasTargetFocus()) return FocusLost();
                Keyboard.TypeSimultaneously(VirtualKeyShort.CONTROL, VirtualKeyShort.KEY_A);
                if (!HasTargetFocus()) return FocusLost();
                Keyboard.Type(VirtualKeyShort.DELETE);
                Thread.Sleep(FocusPollMs);
            }
            foreach (var character in text)
            {
                if (!HasTargetFocus()) return FocusLost();
                Keyboard.Type(character);
            }
        }
        catch (OperationCanceledException) { throw; }
        catch (Exception error)
        {
            return Failed(request, "ACTION_FAILED", Shorten(error.Message), identity, evidence);
        }
        return Succeeded(request, evidence, identity, request.ClearBefore ? "keyboard:clear+type" : "keyboard:type", "typed", text.Length);
    }

    private sealed record WriteWindow(int Pid, string Hwnd, string ProcessStartFileTime);

    private static bool BoundWriteAllowed(IntPtr hwnd, int pid, AutomationElement element, string bindingVariable)
    {
        try {
            var binding = JsonSerializer.Deserialize<WriteWindow>(Environment.GetEnvironmentVariable(bindingVariable) ?? "", HostJson.JsonOptions);
            if (binding == null || binding.Pid != pid || !TryReadWindowHandle(binding.Hwnd, out long handle) || hwnd.ToInt64() != handle ||
                !long.TryParse(binding.ProcessStartFileTime, out long start) || NativeWindows.GetAncestor(hwnd, NativeWindows.GA_ROOT) != hwnd)
                return false;
            using var process = Process.GetProcessById(pid);
            if (process.StartTime.ToFileTimeUtc() != start || !element.Properties.ProcessId.TryGetValue(out int owner) || owner != pid)
                return false;
            return NativeWindows.GetWindowThreadProcessId(hwnd, out var windowPid) != 0 && windowPid == pid &&
                NativeWindows.GetWindowThreadProcessId(NativeWindows.GetForegroundWindow(), out var foregroundPid) != 0 &&
                foregroundPid != 0 && foregroundPid != pid;
        } catch { return false; }
    }

    private static InspectResponse SetValue(InspectRequest request, AutomationElement target, IntPtr hwnd, UiTargetDto evidence, ResolvedWindow identity)
    {
        if (Disabled(target))
            return Failed(request, "TARGET_DISABLED", "Target control is disabled; its value was not written.", identity, evidence);
        if (!target.Patterns.Value.TryGetPattern(out var value))
            return Failed(request, "NO_VALUE_PATTERN",
                "Target control does not expose ValuePattern for direct writes.", identity, evidence);

        bool readOnly = false;
        try { readOnly = value.IsReadOnly.Value; }
        catch (OperationCanceledException) { throw; }
        catch { /* 读取失败不构成只读证据，交由写入结果说明。 */ }
        if (readOnly)
            return Failed(request, "VALUE_READONLY", "Target control reports a read-only value.", identity, evidence);

        if (request.BackgroundOnly && !BoundWriteAllowed(hwnd, identity.Pid, target, "WINCODE_UI_WRITE_WINDOW"))
            return Failed(request, "UI_WRITE_TARGET_DENIED", "The target must be the launcher's bound window in a matching background process.", identity, evidence);
        try { value.SetValue(request.InputText!); }
        catch (OperationCanceledException) { throw; }
        catch (Exception error)
        {
            return Failed(request, "ACTION_FAILED", Shorten(error.Message), identity, evidence);
        }
        return Succeeded(request, evidence, identity, "ValuePattern", "value-set", request.InputText!.Length);
    }

    private static InspectResponse RequestWpfShortcut(InspectRequest request, AutomationElement target, IntPtr hwnd,
        UiTargetDto evidence, ResolvedWindow identity, CancellationToken cancellationToken)
    {
        if (evidence.AutomationId != request.TargetAutomationId || evidence.ClassName != WpfShortcutClass ||
            evidence.ControlType != "Custom" || !target.Properties.FrameworkId.TryGetValue(out var framework) || framework != "WPF" ||
            !target.Patterns.Invoke.TryGetPattern(out var invoke))
            return Failed(request, "TARGET_NOT_REGISTERED", "The control is not an application-declared WPF shortcut.", identity, evidence);
        if (evidence.IsEnabled != true)
            return Failed(request, "TARGET_DISABLED", "The shortcut is disabled or its enabled state is unavailable.", identity, evidence);
        cancellationToken.ThrowIfCancellationRequested();
        if (!BoundWriteAllowed(hwnd, identity.Pid, target, "WINCODE_UI_SHORTCUT_WINDOW"))
            return Failed(request, "UI_WRITE_TARGET_DENIED", "The authorized shortcut window must be in a matching background process.", identity, evidence);
        var response = RunPattern(request, evidence, identity, "WpfRoutedKey", "shortcut-requested", invoke.Invoke);
        response.BackgroundOnly = true;
        return response;
    }

    private static InspectResponse RunPattern(InspectRequest request, UiTargetDto evidence, ResolvedWindow identity,
        string method, string status, Action operation)
    {
        try { operation(); }
        catch (OperationCanceledException) { throw; }
        catch (Exception error)
        {
            return Failed(request, "ACTION_FAILED", Shorten(error.Message), identity, evidence);
        }
        return Succeeded(request, evidence, identity, method, status);
    }

    /// <summary>只在已处于前台的目标窗口中请求一次焦点，失去前台立即停止。</summary>
    private static bool FocusConfirmed(AutomationElement target, Func<bool> inForeground, Func<bool> hasTargetFocus, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (hasTargetFocus()) return true;
        if (!inForeground()) return false;
        try { target.Focus(); }
        catch (OperationCanceledException) { throw; }
        catch { return false; }

        var elapsed = Stopwatch.StartNew();
        while (inForeground() && elapsed.ElapsedMilliseconds < FocusWaitMs)
        {
            if (hasTargetFocus()) return true;
            Thread.Sleep(FocusPollMs);
        }
        return false;
    }

    private static bool Disabled(AutomationElement element)
    {
        try { return element.Properties.IsEnabled.TryGetValue(out var enabled) && !enabled; }
        catch (OperationCanceledException) { throw; }
        catch { return false; }
    }

    private static UiTargetDto DescribeCached(
        Uia.IUIAutomationElement nativeTarget, AutomationElement target,
        Uia.IUIAutomation nativeAutomation, object notSupported)
    {
        try
        {
            var cached = nativeTarget.BuildUpdatedCache(UiTreeReader.CreateReadCacheRequest(nativeAutomation, readStates: false));
            var node = UiTreeReader.ReadCachedElementProperties(cached, notSupported, 0, null, new RectDto(0, 0, 0, 0), readStates: false);
            return new UiTargetDto
            {
                AutomationId = node.AutomationId,
                Name = node.Name,
                ClassName = node.ClassName,
                ControlType = node.ControlType,
                IsEnabled = node.IsEnabled,
                IsOffscreen = node.IsOffscreen,
                Bounds = node.Bounds,
                PropertyIssues = node.PropertyIssues
            };
        }
        catch (OperationCanceledException) { throw; }
        catch { return Describe(target); }
    }

    private static UiTargetDto Describe(AutomationElement element)
    {
        var issues = new List<string>();
        var dto = new UiTargetDto();
        void Read<T>(string name, IAutomationProperty<T> property, Action<T> assign) =>
            UiPropertyEvidence.Read(name, property, assign, issues);
        static string? Clip(string? value) => value?.Length > 256 ? value[..256] : value;
        Read("automationId", element.Properties.AutomationId, value => dto.AutomationId = Clip(value));
        Read("name", element.Properties.Name, value => dto.Name = Clip(value));
        Read("className", element.Properties.ClassName, value => dto.ClassName = Clip(value));
        Read("controlType", element.Properties.ControlType, value => dto.ControlType = value.ToString());
        Read("isEnabled", element.Properties.IsEnabled, value => dto.IsEnabled = value);
        Read("isOffscreen", element.Properties.IsOffscreen, value => dto.IsOffscreen = value);
        Read("bounds", element.Properties.BoundingRectangle, rect => dto.Bounds = new RectDto(rect.X, rect.Y, rect.Width, rect.Height));
        if (issues.Count > 0) dto.PropertyIssues = issues;
        return dto;
    }

    private static string Shorten(string message) =>
        message.Length <= MaxMessageLength ? message : message[..MaxMessageLength];

    private static InspectResponse Succeeded(InspectRequest request, UiTargetDto target, ResolvedWindow identity,
        string method, string status, int? inputLength = null) => new()
    {
        SchemaVersion = "1.0",
        ProtocolVersion = "1.0",
        RequestId = request.RequestId,
        Success = true,
        Action = request.Action,
        Status = status,
        ActionMethod = method,
        ActionTarget = target,
        InputLength = inputLength,
        Pid = identity.Pid,
        Hwnd = identity.Hwnd,
    };

    private static InspectResponse Failed(InspectRequest request, string errorCode, string errorMessage,
        ResolvedWindow identity, UiTargetDto? target = null, List<CandidateWindowDto>? candidateWindows = null) => new()
    {
        SchemaVersion = "1.0",
        ProtocolVersion = "1.0",
        RequestId = request.RequestId,
        Success = false,
        Action = request.Action,
        ErrorCode = errorCode,
        ErrorMessage = errorMessage,
        ActionTarget = target,
        CandidateWindows = candidateWindows,
        Pid = identity.Pid,
        Hwnd = identity.Hwnd,
    };

    /// <summary>无法解析窗口时仍未确定目标，故用请求值报告边界。</summary>
    private static InspectResponse Failed(InspectRequest request, string errorCode, string errorMessage,
        List<CandidateWindowDto>? candidateWindows = null) =>
        Failed(request, errorCode, errorMessage,
            new ResolvedWindow(request.Pid, request.Hwnd ?? string.Empty), null, candidateWindows);

    private readonly record struct ResolvedWindow(int Pid, string Hwnd);
}
