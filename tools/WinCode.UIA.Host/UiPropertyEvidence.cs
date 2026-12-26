using FlaUI.Core;
namespace WinCode.UIA.Host;

public static class UiPropertyEvidence
{
    // Never substitute a value-type default for unsupported/failed UIA reads.
    public static void Read<T>(string name, IAutomationProperty<T> property, Action<T> assign, List<string> issues)
    {
        try {
            if (property.TryGetValue(out var value)) assign(value);
            else issues.Add(name + ":unsupported");
        } catch (OperationCanceledException) { throw; }
        catch { issues.Add(name + ":error"); }
    }

    // Cached COM read with ignoreDefaultValue=1: ReservedNotSupportedValue or null stays unsupported, never default.
    public static void ReadCached<T>(
        string name,
        Func<object?> getter,
        object notSupportedSentinel,
        Func<object, T> convert,
        Action<T> assign,
        List<string> issues)
    {
        try {
            var raw = getter();
            if (raw == null || ReferenceEquals(raw, notSupportedSentinel) || Equals(raw, notSupportedSentinel)) {
                issues.Add(name + ":unsupported");
                return;
            }
            assign(convert(raw));
        } catch (OperationCanceledException) { throw; }
        catch { issues.Add(name + ":error"); }
    }
}
