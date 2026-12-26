using System.Diagnostics;
using System.Text;
using System.Text.Json;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.FindSymbols;
using Microsoft.CodeAnalysis.MSBuild;
using Microsoft.CodeAnalysis.Text;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

/// <summary>
/// 一个工作区的串行语义会话；加载、重载和引用操作不能并发修改本对象。
/// 监听只提供变化提示，查询前后仍检查内容指纹。加载失败后保留失效状态，禁止返回旧证据。
/// </summary>
internal sealed class WorkspaceSession : IDisposable
{
    private readonly string root, projectPath, configuration, framework;
    private readonly FileSystemWatcher watcher;
    private MSBuildWorkspace? workspace;
    private Solution? solution;
    private WorkspaceInputs? inputs;
    private string[] extraFiles = [];
    private string[] documentFiles = [];
    private readonly string[] additionalInputs;
    private string? sdkSelection;
    private string? snapshot;
    private volatile bool invalidated = true;
    private volatile string? watchError;
    private Exception? cleanupFailure;
    private long generation;
    private long configurationGeneration;
    private long lastConfigurationGeneration;
    private int excludedAnalyzers;
    private string[] loadDiagnostics = [], compilationErrors = [];
    private object? diagnosticSummary;

    /// <summary>绑定固定根及配置并启动监听；不在构造时执行 MSBuild，求值由 ReloadAsync 显式启动。</summary>
    public WorkspaceSession(string root, string projectPath, string configuration, string framework, string[]? additionalInputs = null)
    {
        this.root = root; this.projectPath = projectPath; this.configuration = configuration; this.framework = framework;
        this.additionalInputs = additionalInputs ?? [];
        watcher = new(root) { IncludeSubdirectories = true, NotifyFilter = NotifyFilters.FileName | NotifyFilters.DirectoryName | NotifyFilters.LastWrite | NotifyFilters.Size };
        watcher.Changed += (_, e) => Changed(e.FullPath);
        watcher.Created += (_, e) => Changed(e.FullPath);
        watcher.Deleted += (_, e) => Changed(e.FullPath);
        watcher.Renamed += (_, e) => { Changed(e.OldFullPath); Changed(e.FullPath); };
        watcher.Error += (_, e) => { watchError = e.GetException().Message; Interlocked.Increment(ref generation); };
        watcher.EnableRaisingEvents = true;
    }

    /// <summary>立即推进变更代次，不防抖；重载仅由显式请求执行，避免每个保存事件都运行 targets。</summary>
    private void Changed(string file)
    {
        // 已加载/显式输入优先于目录排除；目录事件保留提示，新源码仍由每次枚举发现。
        var known = extraFiles.Concat(additionalInputs).Any(input => string.Equals(input, file, StringComparison.OrdinalIgnoreCase) ||
            input.StartsWith(file.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase));
        if (known || (!WorkspaceInputs.IsIgnored(root, file) && (WorkspaceInputs.IsAutomaticInput(file) || Directory.Exists(file))))
        {
            Interlocked.Increment(ref generation);
            if (!Directory.Exists(file) && !Path.GetExtension(file).Equals(".cs", StringComparison.OrdinalIgnoreCase))
                Interlocked.Increment(ref configurationGeneration);
        }
    }

    /// <summary>监听或清理失败不可通过重新使用旧会话恢复，要求所属 Host 重启。</summary>
    private void CheckHealth()
    {
        if (watchError != null || cleanupFailure != null)
            throw new HostFailure("HOST_RESTART_REQUIRED", watchError ?? cleanupFailure!.Message);
    }

    /// <summary>
    /// 每次加载尝试前用最多四个 50 ms 观察窗收敛写入通知；不重放请求或额外执行 MSBuild。
    /// 持续写入仍失败，后续内容和事件核查全部保留；这不是全磁盘原子快照保证。
    /// </summary>
    private async Task WaitForQuietInputsAsync(CancellationToken token)
    {
        for (var attempt = 0; attempt < 4; attempt++)
        {
            CheckHealth();
            var before = Interlocked.Read(ref generation);
            await Task.Delay(50, token);
            CheckHealth();
            if (before == Interlocked.Read(ref generation)) return;
        }
        throw new HostFailure("INPUTS_CHANGED", "Input events have not settled; finish writes before reloading.");
    }

    /// <summary>校验窗口内事件代次没有变化；散列期间有写入则拒绝这个不稳定检查点。</summary>
    private async Task<WorkspaceInputs> CaptureAsync(CancellationToken token, bool checkEvents = true, bool freezeDocuments = false)
    {
        CheckHealth();
        var before = Interlocked.Read(ref generation);
        foreach (var file in additionalInputs)
        {
            WorkspaceInputs.Inside(root, file);
            if (!File.Exists(file)) throw new HostFailure("INPUT_UNAVAILABLE", "Additional input must exist as a file: " + Path.GetRelativePath(root, file));
        }
        var captured = await WorkspaceInputs.CaptureAsync(root, extraFiles.Concat(additionalInputs), token, freezeDocuments ? documentFiles : null);
        CheckHealth();
        if (checkEvents && before != Interlocked.Read(ref generation))
            throw new HostFailure("INPUTS_CHANGED", "Inputs changed while reading; reload after writes finish.");
        if (sdkSelection != null && captured.SdkSelection != sdkSelection)
            throw new HostFailure("HOST_RESTART_REQUIRED", "global.json changed; restart Host to select MSBuild again.");
        return captured;
    }

    /// <summary>
    /// 废弃旧快照后重新加载。至多两次尝试，用于首次设计时生成文件/发现元数据的稳定化。
    /// 取消、文件变化或加载失败都不恢复旧身份。SDK 选择变化需要新进程，不能本进程热切换。
    /// </summary>
    public async Task<object> ReloadAsync(string? id, CancellationToken token)
    {
        invalidated = true;
        CheckHealth();
        var clock = Stopwatch.StartNew();
        if (await TryIncrementalReloadAsync(id, clock, token) is { } incremental)
            return incremental;
        ReleaseWorkspace();
        // 删除的旧文档必须使查询失效，但不能阻止新项目模型重新发现当前输入集合。
        extraFiles = extraFiles.Where(File.Exists).ToArray();
        for (var attempt = 0; attempt < 2; attempt++)
        {
            token.ThrowIfCancellationRequested();
            await WaitForQuietInputsAsync(token);
            // 设计时构建会触碰 obj 缓存；加载阶段按内容比较，另单独拒绝配置求值期间的配置写入。
            var configurationBefore = Interlocked.Read(ref configurationGeneration);
            var before = await CaptureAsync(token, checkEvents: false);
            sdkSelection ??= before.SdkSelection;
            DesignTimeBuild.Prepare(root, projectPath, configuration, framework, OwnedBuildOutputs.Instance, token);
            workspace = MSBuildWorkspace.Create(DesignTimeBuild.Properties(configuration, framework));
            try
            {
                await workspace.OpenProjectAsync(projectPath, cancellationToken: token);
                // OpenProjectAsync 可能返回部分项目而不抛异常；结构化加载失败不能伪装成 ready。
                ReadLoadDiagnostics();
                var candidate = workspace.CurrentSolution;
                excludedAnalyzers = candidate.Projects.Sum(p => p.AnalyzerReferences.Count);
                var required = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                var documents = new List<string>();
                foreach (var project in candidate.Projects.ToArray())
                {
                    required.Add(WorkspaceInputs.Inside(root, project.FilePath!));
                    foreach (var document in project.Documents)
                    {
                        var file = WorkspaceInputs.Inside(root, document.FilePath!);
                        required.Add(file); documents.Add(file);
                    }
                    foreach (var document in project.AdditionalDocuments)
                        if (document.FilePath != null) required.Add(WorkspaceInputs.Inside(root, document.FilePath));
                    // SDK/包提供的分析配置可位于根外；只接受加载图已明确报告的文件，读取时仍拒绝链接。
                    foreach (var document in project.AnalyzerConfigDocuments)
                        if (document.FilePath != null) required.Add(Path.GetFullPath(document.FilePath));
                    foreach (var metadata in project.MetadataReferences.OfType<PortableExecutableReference>())
                        if (metadata.FilePath != null) required.Add(metadata.FilePath);
                    candidate = candidate.WithProjectAnalyzerReferences(project.Id, []);
                }
                extraFiles = required.ToArray();
                documentFiles = documents.ToArray();
                var captured = await CaptureAsync(token, checkEvents: false, freezeDocuments: true);
                if (before.Fingerprint != captured.Fingerprint)
                {
                    ReleaseWorkspace();
                    if (attempt == 0) continue;
                    throw new HostFailure("INPUTS_CHANGED", "Inputs did not stabilize during load.");
                }
                // 显式固定每份文档文本，防止 FileTextLoader 在首次查询时才读取更新后的磁盘文件。
                foreach (var document in candidate.Projects.SelectMany(p => p.Documents).ToArray())
                {
                    // MSBuild 的 CodePage/BOM 决定解码；快照固定字节不能把项目编码改成 UTF-8。
                    var loadedText = await document.GetTextAsync(token);
                    using var content = new MemoryStream(captured.Files[document.FilePath!], false);
                    candidate = candidate.WithDocumentText(document.Id, SourceText.From(content, loadedText.Encoding, throwIfBinaryDetected: true));
                }
                return await FinalizeSnapshotAsync(id, candidate, captured, configurationBefore, clock, "full", token);
            }
            catch { ReleaseWorkspace(); throw; }
        }
        throw new HostFailure("INPUTS_CHANGED", "Reload required.");
    }

    /// <summary>
    /// 保守的纯 .cs 增量快照快路径：仅当工作区健康、无配置变更事件、文件集合完全一致且仅已加载的 .cs 文档内容变化时，
    /// 通过 Solution.WithDocumentText 局部更新并重编译校验；任一前提不满足时返回 null，交由全量 MSBuild 重载。
    /// </summary>
    private async Task<object?> TryIncrementalReloadAsync(string? id, Stopwatch clock, CancellationToken token)
    {
        if (workspace == null || solution == null || inputs == null || sdkSelection == null)
            return null;
        if (Interlocked.Read(ref configurationGeneration) != lastConfigurationGeneration)
            return null;
        if (documentFiles.Length == 0 || !extraFiles.All(File.Exists))
            return null;

        token.ThrowIfCancellationRequested();
        try
        {
            await WaitForQuietInputsAsync(token);
            var configurationBefore = Interlocked.Read(ref configurationGeneration);
            if (configurationBefore != lastConfigurationGeneration)
                return null;
            if (!extraFiles.All(File.Exists))
                return null;

            WorkspaceInputs captured;
            try
            {
                captured = await CaptureAsync(token, checkEvents: false, freezeDocuments: true);
            }
            catch (FileNotFoundException) when (additionalInputs.All(File.Exists))
            {
                return null;
            }
            catch (DirectoryNotFoundException) when (additionalInputs.All(File.Exists))
            {
                return null;
            }

            if (configurationBefore != Interlocked.Read(ref configurationGeneration))
                return null;

            var previousHashes = inputs.FileHashes;
            if (captured.FileHashes.Count != previousHashes.Count)
                return null;

            var loadedDocuments = new HashSet<string>(documentFiles, StringComparer.OrdinalIgnoreCase);
            var changedDocuments = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var (file, hash) in captured.FileHashes)
            {
                if (!previousHashes.TryGetValue(file, out var previousHash))
                    return null;
                if (string.Equals(hash, previousHash, StringComparison.Ordinal))
                    continue;
                if (!loadedDocuments.Contains(file) || !Path.GetExtension(file).Equals(".cs", StringComparison.OrdinalIgnoreCase))
                    return null;
                changedDocuments.Add(file);
            }
            // 无任何已加载 .cs 内容变化时的显式重载应走全量 MSBuild（例如外部未跟踪 targets 输入变化或强制重载）。
            if (changedDocuments.Count == 0)
                return null;

            var candidate = solution;
            foreach (var document in candidate.Projects.SelectMany(p => p.Documents).ToArray())
            {
                if (document.FilePath == null || !changedDocuments.Contains(document.FilePath))
                    continue;
                var loadedText = await document.GetTextAsync(token);
                using var content = new MemoryStream(captured.Files[document.FilePath], false);
                candidate = candidate.WithDocumentText(document.Id, SourceText.From(content, loadedText.Encoding, throwIfBinaryDetected: true));
            }

            return await FinalizeSnapshotAsync(id, candidate, captured, configurationBefore, clock, "incremental", token);
        }
        catch { ReleaseWorkspace(); throw; }
    }

    /// <summary>执行编译诊断、后置输入指纹复核并签发新快照身份，全量与增量路径共用同一新鲜度契约。</summary>
    private async Task<object> FinalizeSnapshotAsync(string? id, Solution candidate, WorkspaceInputs captured, long configurationBefore, Stopwatch clock, string reloadMode, CancellationToken token)
    {
        var errors = new List<string>();
        var byCode = new Dictionary<string, int>();
        var byProject = new Dictionary<string, int>();
        foreach (var project in candidate.Projects)
        {
            var compilation = await project.GetCompilationAsync(token);
            var diagnostics = compilation!.GetDiagnostics(token).Where(d => d.Severity == DiagnosticSeverity.Error).ToArray();
            byProject[Path.GetRelativePath(root, project.FilePath!)] = diagnostics.Length;
            foreach (var diagnostic in diagnostics) byCode[diagnostic.Id] = byCode.GetValueOrDefault(diagnostic.Id) + 1;
            errors.AddRange(diagnostics.Take(20).Select(d => d.ToString()));
        }
        var after = await CaptureAsync(token, checkEvents: false);
        if (captured.Fingerprint != after.Fingerprint)
            throw new HostFailure("INPUTS_CHANGED", "Input contents changed during compilation.");
        if (configurationBefore != Interlocked.Read(ref configurationGeneration))
            throw new HostFailure("INPUTS_CHANGED", "Build input events arrived during loading; wait for writes to settle and reload.");
        var completedDiagnostics = ReadLoadDiagnostics();
        solution = candidate;
        // 稳定快照只保留摘要，文档已固定；不长期保留 SDK/包程序集的大块字节数组。
        inputs = after with { Files = new Dictionary<string, byte[]>() };
        lastConfigurationGeneration = configurationBefore;
        snapshot = Guid.NewGuid().ToString("N");
        loadDiagnostics = completedDiagnostics;
        compilationErrors = errors.ToArray();
        // Counts precede sample limits; bounded breakdowns retain explicit omitted totals.
        diagnosticSummary = new {
            compilationErrorCount = byCode.Values.Sum(), loadDiagnosticCount = loadDiagnostics.Length,
            byCode = byCode.OrderBy(p => p.Key, StringComparer.Ordinal).Take(10).Select(p => new { key = p.Key, count = p.Value }).ToArray(),
            codesOmitted = Math.Max(0, byCode.Count - 10),
            byProject = byProject.OrderBy(p => p.Key, StringComparer.Ordinal).Take(10).Select(p => new { key = p.Key, count = p.Value }).ToArray(),
            projectsOmitted = Math.Max(0, byProject.Count - 10)
        };
        invalidated = false;
        return new { id, type = "ready", success = true, protocolVersion = 2, snapshot,
            hostIdentity = HostBuildIdentity.Current, referenceDeclaration = true, reloadMode,
            projects = candidate.ProjectIds.Count, configuration, framework, loadMs = clock.ElapsedMilliseconds,
            inputPolicy = new { version = 2, additionalInputs = additionalInputs.Select(file => Path.GetRelativePath(root, file)).ToArray() },
            loadDiagnostics, compilationErrors, diagnosticSummary, excludedAnalyzers, scope = "loaded-solution-snapshot",
            processTreeGuard = OperatingSystem.IsWindows(), diskFreshnessVerified = false, freshness = Freshness(after) };
    }

    /// <summary>按 Roslyn 的诊断类别拒绝项目加载失败；源码编译错误由 compilationErrors 单独保留。</summary>
    private string[] ReadLoadDiagnostics()
    {
        var diagnostics = workspace!.Diagnostics.ToArray();
        var failures = diagnostics.Where(d => d.Kind == WorkspaceDiagnosticKind.Failure).Take(20).ToArray();
        if (failures.Length > 0)
            throw new HostFailure("PROJECT_LOAD_FAILED", string.Join(Environment.NewLine, failures.Select(d => d.ToString())));
        return diagnostics.Select(d => d.ToString()).ToArray();
    }

    /// <summary>描述检查的明确范围；自定义 targets 的任意外部输入、环境与整个磁盘不在保证范围内。</summary>
    private static object Freshness(WorkspaceInputs value) => new {
        status = "checked", scope = "compilation-inputs-and-explicit-files",
        fingerprint = value.Fingerprint, files = value.FileCount, bytes = value.Bytes,
        externalCustomInputsVerified = false
    };

    /// <summary>比较当前输入与已加载模型；任何读取失败或变化都会使该身份永久失效，直到显式 reload。</summary>
    private async Task EnsureCurrentAsync(string requestedSnapshot, CancellationToken token)
    {
        if (invalidated || snapshot != requestedSnapshot || inputs == null || solution == null)
            throw new HostFailure("SNAPSHOT_STALE", "Snapshot expired; reload and relocate the symbol.");
        try
        {
            var current = await CaptureAsync(token);
            if (current.Fingerprint != inputs.Fingerprint)
                throw new HostFailure("SNAPSHOT_STALE", "Workspace inputs changed; reload and relocate the symbol.");
        }
        catch (OperationCanceledException) { throw; }
        catch (IOException error) { invalidated = true; throw new HostFailure("SNAPSHOT_STALE", "Tracked input unavailable: " + error.Message); }
        catch { invalidated = true; throw; }
    }

    /// <summary>
    /// 在固定编译上下文中检索声明，返回可直接用于引用的声明标识符偏移。
    /// partial 声明按同项目 ISymbol 去重；不同项目仍保留独立身份。截断与生成器缺口不隐瞒。
    /// </summary>
    public async Task<object> SymbolsAsync(JsonElement request, CancellationToken token)
    {
        var requestedSnapshot = request.GetProperty("snapshot").GetString()!;
        await EnsureCurrentAsync(requestedSnapshot, token);
        var query = request.GetProperty("query").GetString();
        var exactName = request.TryGetProperty("exactName", out var exact) && exact.GetBoolean();
        if (string.IsNullOrWhiteSpace(query) || query.Length > 256) throw new HostFailure("INVALID_ARGUMENT", "Query must contain 1–256 characters.");
        var kind = request.TryGetProperty("kind", out var filter) ? filter.GetString() : null;
        var scopeFile = request.TryGetProperty("file", out var file) ? WorkspaceInputs.Inside(root, file.GetString()!) : null;
        var symbols = new List<object>();
        var totalFound = 0;
        foreach (var project in solution!.Projects.OrderBy(p => p.FilePath, StringComparer.OrdinalIgnoreCase))
        {
            var seen = new HashSet<ISymbol>(SymbolEqualityComparer.Default);
            foreach (var document in project.Documents.OrderBy(d => d.FilePath, StringComparer.OrdinalIgnoreCase))
            {
                if (scopeFile != null && !string.Equals(scopeFile, document.FilePath, StringComparison.OrdinalIgnoreCase)) continue;
                var syntax = await document.GetSyntaxRootAsync(token);
                var model = await document.GetSemanticModelAsync(token);
                foreach (var node in syntax!.DescendantNodes().OfType<MemberDeclarationSyntax>())
                {
                    token.ThrowIfCancellationRequested();
                    if (!SupportedDeclaration(node)) continue;
                    var originalDeclaration = model!.GetDeclaredSymbol(node, token);
                    if (originalDeclaration == null) continue;
                    var declared = CanonicalDeclaration(originalDeclaration);
                    var matches = exactName ? declared.Name.Equals(query, StringComparison.Ordinal)
                        : declared.Name.Contains(query, StringComparison.OrdinalIgnoreCase);
                    if (!matches || !seen.Add(declared)) continue;
                    var declaredKind = DeclarationKind(declared);
                    if (declaredKind == null || (!string.IsNullOrEmpty(kind) && kind != declaredKind && !(kind == "type" && declared is INamedTypeSymbol))) continue;
                    // 限定 partial 所在文件时使用该声明的源位置；不能偷偷改成另一个文件里的首个声明。
                    var location = scopeFile == null ? declared.Locations.FirstOrDefault(l => l.IsInSource) :
                        originalDeclaration.Locations.FirstOrDefault(l => l.IsInSource && string.Equals(l.SourceTree?.FilePath, scopeFile, StringComparison.OrdinalIgnoreCase));
                    if (location == null) continue;
                    totalFound++;
                    if (symbols.Count == 200) continue;
                    symbols.Add(DescribeDeclaration(project, declared, declaredKind, location));
                }
            }
        }
        await EnsureCurrentAsync(requestedSnapshot, token);
        return new { id = request.GetProperty("id").GetString(), success = true, snapshot, symbols, totalFound,
            truncated = totalFound > symbols.Count, queryComplete = false, loadDiagnostics, compilationErrors, diagnosticSummary, excludedAnalyzers,
            scope = "loaded-solution-snapshot", diskFreshnessVerified = false, freshness = Freshness(inputs!) };
    }

    private static bool SupportedDeclaration(SyntaxNode? node) => node is BaseTypeDeclarationSyntax or DelegateDeclarationSyntax
        or MethodDeclarationSyntax or ConstructorDeclarationSyntax or PropertyDeclarationSyntax;

    private static ISymbol CanonicalDeclaration(ISymbol symbol) => symbol switch {
        IMethodSymbol method => method.PartialDefinitionPart ?? method,
        IPropertySymbol property => property.PartialDefinitionPart ?? property,
        _ => symbol
    };

    private object DescribeDeclaration(Project project, ISymbol symbol, string kind, Location source)
    {
        var file = Path.GetRelativePath(root, source.SourceTree!.FilePath);
        var line = source.GetLineSpan().StartLinePosition;
        return new { name = symbol.Name, kind, file, line = line.Line + 1, column = line.Character + 1,
            signature = symbol.ToDisplayString(), containerName = symbol.ContainingType?.ToDisplayString(),
            location = new { snapshotId = snapshot, project = Path.GetRelativePath(root, project.FilePath!), file, position = source.SourceSpan.Start } };
    }

    /// <summary>映射当前公共声明类别；没有支持的成员不伪装成方法或类型。</summary>
    private static string? DeclarationKind(ISymbol symbol) => symbol switch {
        INamedTypeSymbol type => type.TypeKind switch { TypeKind.Class => "class", TypeKind.Interface => "interface", TypeKind.Struct => "struct", TypeKind.Enum => "enum", TypeKind.Delegate => "type", _ => null },
        IMethodSymbol => "method", IPropertySymbol => "property", _ => null
    };

    /// <summary>调用者摘要：归属于当前快照内具有源位置的成员；只统计本次实际返回的引用。</summary>
    private sealed class CallerBucket
    {
        public int Id { get; init; }
        public string Name { get; init; } = "";
        public string Kind { get; init; } = "";
        public string File { get; init; } = "";
        public int Line { get; init; }
        public int Column { get; init; }
        public string? Signature { get; init; }
        public string? ContainerName { get; init; }
        public bool IsTest { get; init; }
        public int ReferenceCount { get; set; }
    }

    private static readonly HashSet<string> TestAttributeNames = new(StringComparer.Ordinal) {
        "Fact", "Theory", "Test", "TestCase", "TestCaseSource", "TestFixture", "TestClass", "TestMethod", "DataTestMethod", "DataRow", "ClassData", "MemberData"
    };

    private static string Clip(string? value, int maximum) =>
        string.IsNullOrEmpty(value) ? "" : value.Length <= maximum ? value : value[..maximum];

    /// <summary>属性访问器与 partial 声明归并到同一个成员身份，避免同一调用者被拆成多条。</summary>
    private static ISymbol CanonicalCaller(ISymbol symbol)
    {
        if (symbol is IMethodSymbol method)
        {
            if (method.MethodKind is MethodKind.PropertyGet or MethodKind.PropertySet or MethodKind.EventAdd or MethodKind.EventRemove or MethodKind.EventRaise)
                return method.AssociatedSymbol ?? method;
            return method.PartialDefinitionPart ?? method;
        }
        return symbol is IPropertySymbol property ? property.PartialDefinitionPart ?? property : symbol;
    }

    private static (string Kind, string Name)? DescribeCaller(ISymbol symbol) => symbol switch {
        IMethodSymbol { MethodKind: MethodKind.Constructor or MethodKind.StaticConstructor } method => ("constructor", method.ContainingType?.Name ?? method.Name),
        IMethodSymbol { MethodKind: MethodKind.Ordinary, Name: "<Main>$" } => ("method", "top-level statements"),
        IMethodSymbol method => ("method", method.Name),
        IPropertySymbol property => ("property", property.Name),
        IEventSymbol @event => ("event", @event.Name),
        IFieldSymbol field => ("field", field.Name),
        INamedTypeSymbol type => (type.TypeKind switch {
            TypeKind.Interface => "interface", TypeKind.Struct => "struct", TypeKind.Enum => "enum",
            TypeKind.Class => "class", TypeKind.Delegate => "type", _ => "type" }, type.Name),
        _ => null
    };

    /// <summary>类型位置只认名称本体；泛型实参（如 Base&lt;IFoo&gt; 中的 IFoo）是独立的 type-use，不算构造/继承。</summary>
    private static bool IsTypeNamePosition(TypeSyntax type, TextSpan span)
    {
        if (!type.Span.Contains(span)) return false;
        var name = type;
        while (true)
        {
            switch (name)
            {
                case QualifiedNameSyntax qualified: name = qualified.Right; continue;
                case AliasQualifiedNameSyntax alias: name = alias.Name; continue;
                case GenericNameSyntax generic when generic.TypeArgumentList.Span.Contains(span): return false;
                default: return name.Span.Contains(span);
            }
        }
    }

    /// <summary>仅按最内层语法位置区分引用类别；无法判定的成员引用保持 reference，不推断运行时分发。</summary>
    private static string ClassifyReferenceKind(SyntaxNode node, TextSpan span, ISymbol target)
    {
        for (var current = node; current != null; current = current.Parent)
        {
            switch (current)
            {
                case InvocationExpressionSyntax invocation when invocation.Expression.Span.Contains(span) && target is (IMethodSymbol or IPropertySymbol or IEventSymbol):
                    return "call";
                case ObjectCreationExpressionSyntax creation when IsTypeNamePosition(creation.Type, span):
                    return "construct";
                // target-typed new(x)/: base(x) 只有关键字位置是构造引用；参数里的符号引用继续向上归类。
                case ImplicitObjectCreationExpressionSyntax implicitCreation when implicitCreation.NewKeyword.Span.Contains(span):
                    return "construct";
                case ConstructorInitializerSyntax initializer when initializer.ThisOrBaseKeyword.Span.Contains(span):
                    return "construct";
                case BaseListSyntax baseList when baseList.Types.Any(baseType => IsTypeNamePosition(baseType.Type, span)):
                    return "inherit";
                case AttributeSyntax attribute when attribute.Name.Span.Contains(span):
                    return "attribute";
                case StatementSyntax:
                case MemberDeclarationSyntax:
                    return target is ITypeSymbol ? "type-use" : "reference";
            }
        }
        return target is ITypeSymbol ? "type-use" : "reference";
    }

    private static bool IsTestPath(string relativeFile)
    {
        var segments = relativeFile.Replace('\\', '/').Split('/');
        if (segments.Length == 0) return false;
        for (var index = 0; index < segments.Length - 1; index++)
        {
            var segment = segments[index];
            if (segment.Equals("test", StringComparison.OrdinalIgnoreCase) || segment.Equals("tests", StringComparison.OrdinalIgnoreCase) ||
                segment.Equals("__tests__", StringComparison.OrdinalIgnoreCase) || segment.Equals("spec", StringComparison.OrdinalIgnoreCase) ||
                segment.Equals("specs", StringComparison.OrdinalIgnoreCase) || segment.EndsWith(".tests", StringComparison.OrdinalIgnoreCase) ||
                segment.EndsWith(".test", StringComparison.OrdinalIgnoreCase) || segment.EndsWith(".specs", StringComparison.OrdinalIgnoreCase) ||
                segment.EndsWith(".spec", StringComparison.OrdinalIgnoreCase)) return true;
        }
        var stem = Path.GetFileNameWithoutExtension(segments[^1]);
        return stem.EndsWith(".test", StringComparison.OrdinalIgnoreCase) || stem.EndsWith(".spec", StringComparison.OrdinalIgnoreCase) ||
            stem.EndsWith("Test", StringComparison.Ordinal) || stem.EndsWith("Tests", StringComparison.Ordinal) ||
            stem.EndsWith("_test", StringComparison.OrdinalIgnoreCase) || stem.EndsWith("-test", StringComparison.OrdinalIgnoreCase) ||
            stem.EndsWith("_tests", StringComparison.OrdinalIgnoreCase) || stem.EndsWith("-tests", StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>属性类名保留 Attribute 后缀（如 FactAttribute）；同时沿基类匹配自定义测试特性。</summary>
    private static bool IsTestAttribute(AttributeData attribute)
    {
        for (var type = attribute.AttributeClass; type != null; type = type.BaseType)
        {
            var name = type.Name;
            if (TestAttributeNames.Contains(name)) return true;
            if (name.EndsWith("Attribute", StringComparison.Ordinal) && TestAttributeNames.Contains(name[..^"Attribute".Length])) return true;
        }
        return false;
    }

    private static bool IsTestCaller(ISymbol caller, string relativeFile)
    {
        if (IsTestPath(relativeFile)) return true;
        for (var current = caller; current != null; current = current.ContainingSymbol)
            if (current.GetAttributes().Any(IsTestAttribute)) return true;
        return false;
    }

    /// <summary>把引用位置归属到外层成员并分类；同一文档只取一次语法根与语义模型。目标自身声明位置不产生 caller。</summary>
    private async Task<(string ReferenceKind, CallerBucket? Caller)> DescribeReferenceAsync(
        ReferenceLocation reference, ISymbol target,
        HashSet<(string File, int Start, int Length)> definitionSites,
        Dictionary<Document, SyntaxNode?> roots, Dictionary<Document, SemanticModel?> models,
        Dictionary<ISymbol, CallerBucket> callers, List<CallerBucket> callerList, CancellationToken token)
    {
        var location = reference.Location;
        var referenceKind = "reference";
        if (!roots.TryGetValue(reference.Document, out var syntaxRoot))
        {
            syntaxRoot = await reference.Document.GetSyntaxRootAsync(token);
            roots[reference.Document] = syntaxRoot;
        }
        if (syntaxRoot != null)
            referenceKind = ClassifyReferenceKind(syntaxRoot.FindNode(location.SourceSpan, findInsideTrivia: false, getInnermostNodeForTie: true), location.SourceSpan, target);
        // FindReferencesAsync 会带回目标自身的声明位置；声明不是调用者，递归等真实自调用仍按外层成员归属。
        if (definitionSites.Contains((reference.Document.FilePath ?? "", location.SourceSpan.Start, location.SourceSpan.Length)))
            return (referenceKind, null);
        if (!models.TryGetValue(reference.Document, out var model))
        {
            model = await reference.Document.GetSemanticModelAsync(token);
            models[reference.Document] = model;
        }
        var enclosing = model?.GetEnclosingSymbol(location.SourceSpan.Start, token);
        if (enclosing == null) return (referenceKind, null);
        var caller = CanonicalCaller(enclosing);
        if (!callers.TryGetValue(caller, out var bucket))
        {
            var description = DescribeCaller(caller);
            var source = caller.Locations.FirstOrDefault(item => item.IsInSource);
            if (description == null || source?.SourceTree?.FilePath is not string sourceFile || sourceFile.Length == 0) return (referenceKind, null);
            var file = Path.GetRelativePath(root, sourceFile);
            if (file.StartsWith("..", StringComparison.Ordinal) || Path.IsPathRooted(file)) return (referenceKind, null);
            file = file.Replace('\\', '/');
            var line = source.GetLineSpan().StartLinePosition;
            var signature = Clip(caller.ToDisplayString(), 300);
            var container = Clip(caller.ContainingType?.ToDisplayString(), 256);
            bucket = new CallerBucket {
                Id = callerList.Count, Name = Clip(description.Value.Name, 256), Kind = description.Value.Kind, File = file,
                Line = line.Line + 1, Column = line.Character + 1, Signature = signature.Length == 0 ? null : signature,
                ContainerName = container.Length == 0 ? null : container, IsTest = IsTestCaller(caller, file)
            };
            callers[caller] = bucket;
            callerList.Add(bucket);
        }
        bucket.ReferenceCount++;
        return (referenceKind, bucket);
    }

    /// <summary>
    /// 在指定项目的文档中以零基 UTF-16 偏移定位符号，返回一基行列和原始 span。
    /// 查询前后都验证输入；结束时变更则丢弃计算结果，绝不附带旧引用作为成功响应。
    /// </summary>
    public async Task<object> ReferencesAsync(JsonElement request, CancellationToken token)
    {
        var clock = Stopwatch.StartNew();
        var requestedSnapshot = request.GetProperty("snapshot").GetString()!;
        await EnsureCurrentAsync(requestedSnapshot, token);
        var requestedProject = WorkspaceInputs.Inside(root, request.GetProperty("project").GetString()!);
        var file = WorkspaceInputs.Inside(root, request.GetProperty("file").GetString()!);
        var project = solution!.Projects.SingleOrDefault(p => string.Equals(p.FilePath, requestedProject, StringComparison.OrdinalIgnoreCase))
            ?? throw new HostFailure("INVALID_ARGUMENT", "Project is not in the loaded snapshot.");
        var document = project.Documents.SingleOrDefault(d => string.Equals(d.FilePath, file, StringComparison.OrdinalIgnoreCase))
            ?? throw new HostFailure("INVALID_ARGUMENT", "Document is not in the selected project.");
        var position = request.GetProperty("position").GetInt32();
        var limit = request.TryGetProperty("limit", out var value) ? value.GetInt32() : 100;
        if (limit < 1 || limit > 1000) throw new HostFailure("INVALID_ARGUMENT", "Invalid limit.");
        var includeCallers = false;
        if (request.TryGetProperty("includeCallers", out var includeCallersValue))
        {
            if (includeCallersValue.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                throw new HostFailure("INVALID_ARGUMENT", "includeCallers must be a boolean.");
            includeCallers = includeCallersValue.GetBoolean();
        }
        var text = await document.GetTextAsync(token);
        if (position < 0 || position >= text.Length) throw new HostFailure("INVALID_ARGUMENT", "Invalid UTF-16 position.");
        ISymbol symbol;
        object? declaration = null;
        if (request.TryGetProperty("requireDeclaration", out var require) && require.GetBoolean())
        {
            var syntax = (await document.GetSyntaxRootAsync(token))!;
            var identifier = syntax.FindToken(position);
            var node = identifier.Parent;
            var model = await document.GetSemanticModelAsync(token);
            var declared = SupportedDeclaration(node) ? model!.GetDeclaredSymbol(node!, token) : null;
            // A use site can bind to the same symbol. Only the exact identifier in this document identifies the selected declaration.
            var source = declared?.Locations.FirstOrDefault(l => l.SourceTree == syntax.SyntaxTree && l.SourceSpan.Start == position);
            if (source == null || identifier.SpanStart != position || declared == null || DeclarationKind(declared) is not string kind)
                throw new HostFailure("SYMBOL_MISMATCH", "Expected the start of a supported declaration identifier in the selected document.");
            symbol = CanonicalDeclaration(declared);
            declaration = DescribeDeclaration(project, symbol, kind, source);
        }
        else symbol = await SymbolFinder.FindSymbolAtPositionAsync(document, position, token)
                ?? throw new HostFailure("SYMBOL_NOT_FOUND", "No symbol at position.");
        if (request.TryGetProperty("symbolName", out var expected) && symbol.Name != expected.GetString())
            throw new HostFailure("SYMBOL_MISMATCH", "Location does not identify the requested symbol; search again.");
        var found = await SymbolFinder.FindReferencesAsync(symbol, solution, token);
        var locations = found.SelectMany(r => r.Locations).Where(r => r.Location.IsInSource)
            .DistinctBy(r => (r.Document.Id, r.Location.SourceSpan)).ToArray();
        var definitionSites = new HashSet<(string File, int Start, int Length)>(
            symbol.Locations.Where(l => l.IsInSource).Select(l => (l.SourceTree?.FilePath ?? "", l.SourceSpan.Start, l.SourceSpan.Length)));
        var references = new List<object>();
        var callerIndex = new Dictionary<ISymbol, CallerBucket>(SymbolEqualityComparer.Default);
        var callerList = new List<CallerBucket>();
        var roots = new Dictionary<Document, SyntaxNode?>();
        var models = new Dictionary<Document, SemanticModel?>();
        foreach (var location in locations.Take(limit))
        {
            token.ThrowIfCancellationRequested();
            var source = await location.Document.GetTextAsync(token);
            var span = location.Location.SourceSpan;
            var lineSpan = source.Lines.GetLinePositionSpan(span);
            var preview = source.Lines[lineSpan.Start.Line].ToString();
            var projectPath = Path.GetRelativePath(root, location.Document.Project.FilePath!);
            var filePath = Path.GetRelativePath(root, location.Document.FilePath!);
            if (includeCallers)
            {
                var described = await DescribeReferenceAsync(location, symbol, definitionSites, roots, models, callerIndex, callerList, token);
                references.Add(new { project = projectPath, file = filePath, start = span.Start, length = span.Length,
                    line = lineSpan.Start.Line + 1, column = lineSpan.Start.Character + 1, preview = preview[..Math.Min(300, preview.Length)],
                    referenceKind = described.ReferenceKind, callerId = described.Caller?.Id });
            }
            else references.Add(new { project = projectPath, file = filePath, start = span.Start, length = span.Length,
                line = lineSpan.Start.Line + 1, column = lineSpan.Start.Character + 1, preview = preview[..Math.Min(300, preview.Length)] });
        }
        await EnsureCurrentAsync(requestedSnapshot, token);
        if (includeCallers)
            return new { id = request.GetProperty("id").GetString(), success = true, snapshot, symbol = symbol.ToDisplayString(), declaration, references,
                callers = callerList, totalReferences = locations.Length, truncated = locations.Length > limit,
                queryComplete = false, loadDiagnostics, compilationErrors, diagnosticSummary, excludedAnalyzers,
                scope = "loaded-solution-snapshot", diskFreshnessVerified = false, freshness = Freshness(inputs!),
                queryMs = clock.ElapsedMilliseconds, workingSetBytes = Environment.WorkingSet };
        return new { id = request.GetProperty("id").GetString(), success = true, snapshot, symbol = symbol.ToDisplayString(), declaration, references,
            totalReferences = locations.Length, truncated = locations.Length > limit,
            queryComplete = false, loadDiagnostics, compilationErrors, diagnosticSummary, excludedAnalyzers,
            scope = "loaded-solution-snapshot", diskFreshnessVerified = false, freshness = Freshness(inputs!),
            queryMs = clock.ElapsedMilliseconds, workingSetBytes = Environment.WorkingSet };
    }

    /// <summary>释放当前 MSBuildWorkspace；失败留存，禁止后续重载伪装成清理成功。</summary>
    private void ReleaseWorkspace()
    {
        var previous = workspace;
        workspace = null;
        solution = null;
        inputs = null;
        if (previous == null) return;
        try { previous.Dispose(); }
        catch (Exception error) { cleanupFailure = error; throw new HostFailure("HOST_RESTART_REQUIRED", error.Message); }
    }

    /// <summary>关闭监听与工作区；调用方必须先排空当前操作。失败向 Host 退出状态传播。</summary>
    public void Dispose()
    {
        invalidated = true;
        try { watcher.Dispose(); }
        catch (Exception error) { cleanupFailure ??= error; }
        finally { ReleaseWorkspace(); OwnedBuildOutputs.Current?.Dispose(); }
        if (cleanupFailure != null) throw new HostFailure("HOST_RESTART_REQUIRED", cleanupFailure.Message);
    }
}
