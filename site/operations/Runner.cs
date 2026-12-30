using System.Globalization;
using System.Reflection;
using System.Runtime.InteropServices.JavaScript;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Text;
using System.Text.Json;
#if !MODEL_EXPORT
using OpenMcdf;
#endif
#if MODEL_EXPORT
using IOScene;
using IOScene.Formats;
using IOViewer.Exporters;
using IOViewer.Model;
using NwcIO.Scene;
using RvtIO.Scene;
using RvtIO;
#endif

[SupportedOSPlatform("browser")]
internal static partial class Runner
{
    private static void Main() { }

#if IOEXTEND_PARALLEL_DOWNGRADE_RECORDS
    private static RvtIO.Writing.DowngradeRecordBatch.Converter? recordConverter;

    [JSExport]
    internal static string RunDowngradeWithRecordWorkers(string arguments, int capacity, int gzipCapacity)
    {
        if (capacity is < 1 or > 8) throw new ArgumentOutOfRangeException(nameof(capacity));
        var previous = RvtIO.Writing.DowngradeWriter.RecordQueue;
        RvtIO.Writing.DowngradeWriter.RecordQueue = new BrowserRecordQueue(capacity);
        try
        {
#if IOEXTEND_PARALLEL_DOWNGRADE_GZIP
            if (gzipCapacity != 0) return RunDowngradeWithCompression(arguments, gzipCapacity);
#endif
            return Run("RvtIO.Cli", arguments);
        }
        finally { RvtIO.Writing.DowngradeWriter.RecordQueue = previous; }
    }

    [JSExport]
    internal static void ConfigureRecordWorker(byte[] source, byte[] target, byte[] latest, byte[] dropped, int sourceWidth, int release)
    {
        if (dropped.Length % sizeof(ulong) != 0) throw new InvalidDataException("Truncated omitted owner list.");
        recordConverter = new(source, target, latest, MemoryMarshal.Cast<byte, ulong>(dropped.AsSpan()).ToArray(), sourceWidth, release);
    }

    [JSExport]
    internal static byte[] ProcessRecordBatch(byte[] bytes, int mode)
    {
        var converter = recordConverter ?? throw new InvalidOperationException("Record worker has no conversion schema.");
        switch ((RvtIO.Writing.DowngradeRecordBatch.Operation)mode)
        {
            case RvtIO.Writing.DowngradeRecordBatch.Operation.Rewrite:
                return converter.Rewrite(bytes);
            case RvtIO.Writing.DowngradeRecordBatch.Operation.Inspect:
                return converter.Inspect(bytes, includeReferences: false);
            case RvtIO.Writing.DowngradeRecordBatch.Operation.InspectWithReferences:
                return converter.Inspect(bytes, includeReferences: true);
            case RvtIO.Writing.DowngradeRecordBatch.Operation.SetDropped when bytes.Length % sizeof(ulong) == 0:
                converter.SetDropped(MemoryMarshal.Cast<byte, ulong>(bytes.AsSpan()).ToArray());
                return [];
            default:
                throw new InvalidDataException("Invalid RVT record batch command.");
        }
    }

    private sealed class BrowserRecordQueue(int capacity) : RvtIO.Writing.DowngradeRecordBatch.IQueue
    {
        public int Capacity { get; } = capacity;

        public unsafe bool Configure(byte[] source, byte[] target, byte[] latest, ulong[] dropped, int sourceWidth, int release)
        {
            fixed (byte* from = source, to = target, catalog = latest)
            fixed (ulong* owners = dropped)
                return ConfigureRecordWorkers((int)from, source.Length, (int)to, target.Length, (int)catalog, latest.Length,
                    (int)owners, checked(dropped.Length * sizeof(ulong)), sourceWidth, release);
        }

        public unsafe bool SetDropped(ulong[] dropped)
        {
            fixed (ulong* address = dropped)
                return SetRecordWorkerDrops((int)address, checked(dropped.Length * sizeof(ulong)));
        }

        public unsafe int Submit(ReadOnlySpan<byte> input, RvtIO.Writing.DowngradeRecordBatch.Operation mode)
        {
            fixed (byte* address = input) return SubmitRecords((int)address, input.Length, (int)mode);
        }

        public unsafe int Collect(int ticket, Span<byte> output)
        {
            fixed (byte* address = output) return CollectRecords(ticket, (int)address, output.Length);
        }
    }

    [JSImport("recordConfigure", "operation")]
    private static partial bool ConfigureRecordWorkers(int source, int sourceLength, int target, int targetLength,
        int latest, int latestLength, int dropped, int droppedLength, int sourceWidth, int release);

    [JSImport("recordSetDropped", "operation")]
    private static partial bool SetRecordWorkerDrops(int address, int length);

    [JSImport("recordSubmit", "operation")]
    private static partial int SubmitRecords(int address, int length, int mode);

    [JSImport("recordCollect", "operation")]
    private static partial int CollectRecords(int ticket, int address, int length);
#endif

#if RVTIO_EXACT_ZLIB
    [JSExport]
    internal static string ExactZlibCounts() => $"{ExactZlibCount(1)},{ExactZlibCount(0)}";

    [System.Runtime.InteropServices.DllImport("RvtInflateMember", EntryPoint = "rvtio_exact_zlib_count")]
    private static extern uint ExactZlibCount(int accepted);
#endif

#if !MODEL_EXPORT
    [JSExport]
    internal static int ReadRevitVersion(string path)
    {
        using var root = RootStorage.OpenRead(path);
        if (!root.TryOpenStream("BasicFileInfo", out var stream))
            throw new InvalidDataException("В контейнере отсутствуют метаданные Revit.");
        using (stream)
        {
            if (stream.Length is < 12 or > 256 * 1024)
                throw new InvalidDataException("Некорректный размер метаданных Revit.");
            var bytes = new byte[stream.Length];
            stream.ReadExactly(bytes);
            var reader = typeof(RvtIO.RvtFileReader).Assembly.GetType("RvtIO.Parsing.BasicFileInfoReader", throwOnError: true)!;
            var parse = reader.GetMethod("Parse", BindingFlags.Static | BindingFlags.NonPublic)!;
            var info = (Dictionary<string, string>)parse.Invoke(null, [bytes])!;
            return int.TryParse(info.GetValueOrDefault("RevitVersion"), out int year) && year is >= 2008 and <= 2099
                ? year
                : throw new InvalidDataException("По метаданным не удалось определить версию Revit.");
        }
    }
#endif

    [JSExport]
    internal static string Run(string tool, string arguments) => Run(tool, arguments, ifcScratch: false, directScratch: false);

#if IOEXTEND_DOWNGRADE_PAYLOAD_CACHE
    private static string payloadCacheStats = "{}";

    [JSExport]
    internal static string RunDowngradeWithPayloadCache(string arguments)
    {
        payloadCacheStats = "{}";
        RvtIO.Writing.DowngradeWriter.CreatePayloadCache = OpenPayloadCache;
        RvtIO.Writing.DowngradeWriter.PayloadCacheCompleted = completed =>
        {
            payloadCacheStats = FormattableString.Invariant(
                $"{completed.BytesStored},{completed.Hits},{completed.BytesReused},{(completed.Failed ? 1 : 0)}");
        };
        try { return Run("RvtIO.Cli", arguments); }
        finally
        {
            RvtIO.Writing.DowngradeWriter.CreatePayloadCache = null;
            RvtIO.Writing.DowngradeWriter.PayloadCacheCompleted = null;
        }
    }

    private static RvtIO.Writing.DowngradePayloadCache? OpenPayloadCache()
    {
        try
        {
            var stream = new FileStream("/scratch/downgrade-payloads", FileMode.Create,
                FileAccess.ReadWrite, FileShare.None, 128 * 1024);
            return new RvtIO.Writing.DowngradePayloadCache(stream, 1 << 30);
        }
        catch (IOException) { return null; }
    }

    [JSExport]
    internal static string PayloadCacheStats() => payloadCacheStats;
#endif

#if IOEXTEND_PARALLEL_DOWNGRADE_GZIP
    [JSExport]
    internal static string RunDowngradeWithCompression(string arguments, int capacity)
    {
        if (capacity is < 1 or > 16) throw new ArgumentOutOfRangeException(nameof(capacity));
        var queue = new BrowserGzipQueue(capacity);
        var previous = RvtIO.Writing.DowngradePartitionRewriter.CreateGzipQueue;
        RvtIO.Writing.DowngradePartitionRewriter.CreateGzipQueue = () => queue;
        try { return Run("RvtIO.Cli", arguments); }
        finally { RvtIO.Writing.DowngradePartitionRewriter.CreateGzipQueue = previous; }
    }

    private sealed class BrowserGzipQueue(int capacity) : RvtIO.Writing.DowngradePartitionRewriter.IGzipQueue
    {
        public int Capacity { get; } = capacity;

        public unsafe int Submit(ReadOnlySpan<byte> input)
        {
            fixed (byte* address = input) return SubmitGzip((int)address, input.Length);
        }

        public unsafe int Collect(int ticket, Span<byte> output)
        {
            fixed (byte* address = output) return CollectGzip(ticket, (int)address, output.Length);
        }
    }

    [JSImport("gzipSubmit", "operation")]
    private static partial int SubmitGzip(int address, int length);

    [JSImport("gzipCollect", "operation")]
    private static partial int CollectGzip(int ticket, int address, int length);
#endif

#if MODEL_EXPORT && RVT_PARTITION_SCRATCH
    [JSExport]
    internal static string RunIfcFromSource(string arguments) =>
        Run("RvtIO.Cli", arguments, ifcScratch: false, directScratch: false, ifcFromSource: true);

    [JSExport]
    internal static string RunIfcWithScratch(string arguments) => Run("RvtIO.Cli", arguments, ifcScratch: true, directScratch: false);

    [JSExport]
    internal static string RunIfcWithDirectScratch(string arguments) => Run("RvtIO.Cli", arguments, ifcScratch: true, directScratch: true);

    [JSExport]
    internal static string RunRevitSceneWithDirectScratch(string arguments) => Run("RevitScene", arguments, ifcScratch: false, directScratch: true);

    [JSExport]
    internal static string RunRevitSceneBatch(string arguments)
    {
        try
        {
            var args = JsonSerializer.Deserialize<string[]>(arguments);
            if (args is not { Length: 3 or 4 } || args.Skip(1).Distinct().Count() != args.Length - 1)
                throw new ArgumentException("Не заданы пути к файлам.");
            return ExportScene("RevitScene", args, directScratch: true, batch: true);
        }
        catch (Exception error) { return Failure(error, "", ""); }
    }
#endif

    private static string Run(string tool, string arguments, bool ifcScratch, bool directScratch, bool ifcFromSource = false)
    {
        string[] args = JsonSerializer.Deserialize<string[]>(arguments) ?? throw new ArgumentException("Не заданы аргументы.");
#if MODEL_EXPORT
        if (tool is "RevitScene" or "NwcScene")
        {
            try { return ExportScene(tool, args, directScratch); }
            catch (Exception error) { return Failure(error, "", ""); }
        }
#endif
        if (tool is not ("RvtIO.Cli" or "RvtIO.Nwc" or "NwcIO.Cli"))
            throw new ArgumentException("Неизвестный обработчик.", nameof(tool));
        Assembly assembly = Assembly.Load(tool);
        using var output = new TailWriter(args is ["downgrade", ..] ? ReportDowngradeLine : null);
        using var errors = new TailWriter(tool == "RvtIO.Cli" && args is not ["downgrade", ..]
            ? ReportExportLine : null);
        TextWriter originalOutput = Console.Out;
        TextWriter originalErrors = Console.Error;
        try
        {
            Console.SetOut(output);
            Console.SetError(errors);
            int exitCode;
#if MODEL_EXPORT && RVT_PARTITION_SCRATCH
            var cli = assembly.EntryPoint?.DeclaringType;
            var sourceIfc = ifcFromSource
                ? cli?.GetMethod("RunIfcFromSource", BindingFlags.Static | BindingFlags.NonPublic)
                : null;
            if (ifcScratch || sourceIfc != null)
            {
                ReportTiming($"IFC processors: {Environment.ProcessorCount}");
                var progress = new InlineProgress<RvtReadProgress>(update =>
                {
                    if (update.Elements is int elements)
                        ReportElementTable(elements);
                    else if (update.GeometryBlocks is { } blocks)
                        ReportProgress("geometry-blocks", blocks.Completed, blocks.Total);
                    else
                        ReportProgress(update.Phase, update.Completed, update.Total);
                });
                if (sourceIfc != null)
                    exitCode = (int)sourceIfc.Invoke(null, [args, progress])!;
                else
                {
                    var run = cli?.GetMethod("RunIfcWithScratch", BindingFlags.Static | BindingFlags.NonPublic)
                        ?? throw new InvalidOperationException("Не найден обработчик экспорта IFC с временным хранилищем.");
                    using var archive = directScratch ? OpenDirectScratch(triangles: true) : OpenScratch("/scratch/export");
                    Func<Stream> partitions = directScratch ? () => OpenDirectScratch(triangles: false) : () => OpenScratch("/scratch/partitions");
                    exitCode = (int)run.Invoke(null, [args, partitions, archive, progress])!;
                }
            }
            else
#endif
            if (tool == "NwcIO.Cli" && Array.IndexOf(args, "-") >= 0)
            {
                var run = assembly.EntryPoint!.DeclaringType!.GetMethod("Run", BindingFlags.Static | BindingFlags.NonPublic);
                exitCode = (int)run!.Invoke(null, [args, Stream.Null, output, errors])!;
            }
            else
            {
                var entryPoint = assembly.EntryPoint ?? throw new InvalidOperationException("Не найден обработчик.");
                exitCode = (int)entryPoint.Invoke(null, [args])!;
            }
            return JsonSerializer.Serialize(new { exitCode, output = output.ToString(), diagnostics = errors.ToString() });
        }
        catch (Exception error)
        {
            if (error is TargetInvocationException { InnerException: { } cause }) error = cause;
            return Failure(error, output.ToString(), errors.ToString());
        }
        finally
        {
            Console.SetOut(originalOutput);
            Console.SetError(originalErrors);
        }
    }

#if MODEL_EXPORT && RVT_PARTITION_SCRATCH
    private static FileStream OpenScratch(string path) => new(path, FileMode.Create, FileAccess.ReadWrite, FileShare.None, 64 * 1024);

    // The kernel makes millions of small reads and writes to its scratch, and each call to BrowserScratchStream crosses
    // into JS. The page cache of the viewer's reader turns them into page transfers (see ScratchPageStream).
    private const int DirectScratchPageBytes = 64 * 1024;
    private const int DirectScratchPages = 64;

    private static Stream OpenDirectScratch(bool triangles) =>
        new ScratchPageStream(new BrowserScratchStream(triangles), DirectScratchPageBytes, DirectScratchPages);
#endif

    private static string Failure(Exception error, string output, string diagnostics) =>
        JsonSerializer.Serialize(new { exitCode = 1, output, diagnostics, error = error.GetBaseException().Message });

    private static void ReportExportLine(string? line)
    {
        // RvtIO.Cli reports this timing after the reader has returned.
        if (line?.StartsWith("Timing: read ", StringComparison.Ordinal) == true)
            ReportProgress("encode", 0, 0);
        if (line?.StartsWith("Timing: ", StringComparison.Ordinal) == true)
            ReportTiming(line);
    }

    [JSImport("reportTiming", "operation")]
    private static partial void ReportTiming(string detail);

    private static void ReportDowngradeLine(string? line)
    {
        // The CLI writes this line after planning and before it calls DowngradeWriter.
        if (line?.StartsWith("Classes in both: ", StringComparison.Ordinal) == true)
            ReportProgress("rewrite", 0, 0);
        else if (line?.StartsWith("Downgraded: ", StringComparison.Ordinal) == true)
            ReportProgress("report", 0, 0);
    }

    [JSImport("reportProgress", "operation")]
    private static partial void ReportProgress(string phase,
        [JSMarshalAs<JSType.Number>] long completed, [JSMarshalAs<JSType.Number>] long total);

#if MODEL_EXPORT
    // The host may end the read here, by throwing, when the element table says the model is too large for its memory plan.
    [JSImport("reportElementTable", "operation")]
    private static partial void ReportElementTable(int elements);

    private static string ExportScene(string tool, string[] args, bool directScratch, bool batch = false)
    {
        if (!batch && args.Length != 2) throw new ArgumentException("Не заданы пути к файлам.");
        string input = args[0];
        if (tool == "NwcScene")
        {
            var nwc = NwcSceneReader.Read(input);
            return WriteSceneResults(new ViewerDocument(nwc.Document), nwc.Diagnostics, args, batch);
        }
        var options = new RvtSceneOptions
        {
            ReadProgress = new InlineProgress<RvtReadProgress>(update =>
            {
                if (update.Elements is int elements)
                    ReportElementTable(elements);
#if RVT_PARTITION_SCRATCH
                else if (update.GeometryBlocks is { } blocks)
                    ReportProgress("geometry-blocks", blocks.Completed, blocks.Total);
#endif
                else
                    ReportProgress(update.Phase, update.Completed, update.Total);
            }),
#if RVT_PARTITION_SCRATCH
            ReadSourceSceneGeometry = true,
            MeshProgress = new InlineProgress<(int Completed, int Total)>(update =>
                ReportProgress("meshes", update.Completed, update.Total)),
#endif
        };
        bool family = RevitFamily.Is(input);
        if (family) RevitFamily.Configure(options);
#if RVT_PARTITION_SCRATCH
        if (directScratch && !family)
        {
            options.ModelKey = Path.GetFileName(input);
            options.CreatePartitionScratch = () => OpenDirectScratch(triangles: false);
            using var source = File.OpenRead(input);
            using var archive = OpenDirectScratch(triangles: true);
            var scene = RvtSceneReader.ReadStream(source, options, archive);
            string response = WriteSceneResults(RevitFamily.Document(scene), scene.Diagnostics, args, batch);
            ReportTiming("OPFS scene export");
            return response;
        }
#endif
        var result = RvtSceneReader.Read(input, options);
        return WriteSceneResults(RevitFamily.Document(result), result.Diagnostics, args, batch);
    }

    private static string WriteSceneResults(ViewerDocument document, IReadOnlyList<SceneDiagnostic> warnings,
        string[] args, bool batch)
    {
        var sceneError = warnings.FirstOrDefault(item => item.Severity == SceneSeverity.Error);
        if (sceneError is not null) throw new InvalidDataException(sceneError.Message);
        var diagnostics = string.Join("\n", warnings.Take(30).Select(item => item.Message));
        if (!batch)
        {
            ReportProgress("encode", 0, 0);
            WriteScene(document, args[1]);
            return JsonSerializer.Serialize(new { exitCode = 0, diagnostics, output = "" });
        }

        var outputErrors = new string?[args.Length - 1];
        for (int i = 0; i < outputErrors.Length; i++)
        {
            ReportProgress("encode", i, outputErrors.Length);
            try { WriteScene(document, args[i + 1]); }
            catch (Exception error) { outputErrors[i] = error.GetBaseException().Message; }
        }
        return JsonSerializer.Serialize(new { exitCode = 0, diagnostics, output = "", outputErrors });
    }

    private static void WriteScene(ViewerDocument document, string output)
    {
        // A family with a program writes its types to HTML even when its saved geometry is hidden. GLB and OBJ need geometry.
        bool typesOnly = Path.GetExtension(output) == ".html" && document.FamilyTypes?.Program is not null;
        if (document.Scene.Instances.Count == 0 && !typesOnly)
            throw new InvalidDataException("The model has no geometry to export.");
        // Each file write crosses into JavaScript and may write directly to OPFS.
        const int bufferSize = 64 * 1024;
        using var stream = File.Create(output, bufferSize);
        switch (Path.GetExtension(output))
        {
            case ".glb":
                GlbSceneWriter.Write(document.Scene, stream);
                break;
            case ".obj":
                using (var writer = new StreamWriter(stream, encoding: null, bufferSize: bufferSize))
                    ObjSceneWriter.Write(document.Scene, writer);
                break;
            case ".html":
                HtmlViewerExporter.Export(document, stream);
                break;
            default:
                throw new ArgumentException("Неизвестный формат экспорта.");
        }
    }

    private sealed class InlineProgress<T>(Action<T> report) : IProgress<T>
    {
        public void Report(T value) => report(value);
    }
#endif

    private sealed class TailWriter(Action<string?>? onLine = null) : StringWriter(CultureInfo.InvariantCulture)
    {
        private const int Limit = 16_384;

        public override void WriteLine(string? value)
        {
            Write(value);
            Write(NewLine);
            onLine?.Invoke(value);
        }

        public override void Write(char value)
        {
            base.Write(value);
            Trim();
        }

        public override void Write(string? value)
        {
            base.Write(value is { Length: > Limit } ? value[^Limit..] : value);
            Trim();
        }

        public override void Write(ReadOnlySpan<char> value)
        {
            base.Write(value.Length > Limit ? value[^Limit..] : value);
            Trim();
        }

        private void Trim()
        {
            StringBuilder text = GetStringBuilder();
            if (text.Length > Limit * 2) text.Remove(0, text.Length - Limit);
        }
    }
}
