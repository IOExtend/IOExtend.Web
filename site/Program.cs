#if NATIVE_AOT_READER
using System.Runtime.InteropServices;
#endif
using System.Runtime.InteropServices.JavaScript;
using System.Runtime.Versioning;
using IOScene;
using IOViewer.Exporters;
using IOViewer.Model;
#if !FAST_RVT_READER
using NwcIO;
using NwcIO.Model;
using NwcIO.Scene;
#endif
using RvtIO;
using RvtIO.Scene;

[SupportedOSPlatform("browser")]
internal static partial class Program
{
    private static void Main() { }

#if BROWSER_THREADS
    [JSExport]
    internal static Task OpenModel(string name, [JSMarshalAs<JSType.Number>] long length, bool useScratch) =>
        OpenForWorker(name, length, useScratch, usePages: false);

#if LOCAL_MESH_PAGES
    [JSExport]
    internal static Task OpenPagedModel(string name, [JSMarshalAs<JSType.Number>] long length) =>
        OpenForWorker(name, length, useScratch: true, usePages: true);
#endif

    private static Task OpenForWorker(string name, long length, bool useScratch, bool usePages)
    {
        try
        {
            var html = OpenModelCore(name, length, useScratch, usePages);
            if (html.Length > 0) ReportHtml(html);
        }
        catch (Exception error)
        {
            // Exceptions thrown before returning a task do not reach the threaded JS caller.
            ReportFailure(error is OutOfMemoryException ? nameof(OutOfMemoryException) : error.Message,
                error is AggregateException);
        }
        return Task.CompletedTask;
    }
#else
    [JSExport]
    internal static byte[] OpenModel(string name, [JSMarshalAs<JSType.Number>] long length, bool useScratch) =>
        OpenModelCore(name, length, useScratch, usePages: false);

#if LOCAL_MESH_PAGES
    [JSExport]
    internal static byte[] OpenPagedModel(string name, [JSMarshalAs<JSType.Number>] long length) =>
        OpenModelCore(name, length, useScratch: true, usePages: true);
#endif
#endif

#if NATIVE_AOT_READER
    private static byte[] OpenModelCore(string name, long length, bool useScratch, bool usePages)
    {
        try
        {
            KeepLowMemory();
            return ReadModel(name, length, useScratch, usePages);
        }
        catch (Exception error)
        {
            // This runtime hands JavaScript an exception without its message.
            ReportFailure(error is OutOfMemoryException ? nameof(OutOfMemoryException) : error.Message, false);
            return [];
        }
    }

    /// <summary>Leaves free blocks of the smallest size at the start of the heap.</summary>
    /// <remarks>This compiler tells a pointer to a generic method by its top bit, which it adds to the address of an 8-byte
    /// descriptor allocated at the first call. A descriptor above 2 GiB loses the mark, and the call traps. The allocator takes
    /// a block of this size from the freed ones first; every second block stays, so that they do not join into larger ones.</remarks>
    private static unsafe void KeepLowMemory()
    {
        var blocks = new nint[1 << 16];
        for (int i = 0; i < blocks.Length; i++) blocks[i] = (nint)NativeMemory.Alloc(8);
        for (int i = 0; i < blocks.Length; i += 2) NativeMemory.Free((void*)blocks[i]);
    }

    private static byte[] ReadModel(string name, long length, bool useScratch, bool usePages)
#else
    private static byte[] OpenModelCore(string name, long length, bool useScratch, bool usePages)
#endif
    {
        if (length <= 0)
            throw new InvalidDataException("emptyFile");

        string extension = Path.GetExtension(name).ToLowerInvariant();
        bool revit = extension is ".rvt" or ".rfa";
        // A family opens on the standalone page: it switches the types, and the paged viewer does not.
        bool family = RevitFamily.Is(name);
        using var stream = new BrowserFileStream(length, ReadRange, cacheSectors: revit && useScratch);
#if !FAST_RVT_READER
        bool retryNonTriangles = false;
#endif
#if LOCAL_MESH_PAGES && !FAST_RVT_READER
        if (usePages && !revit && length >= LargeNavisworksBytes)
        {
            if (ReadLargeNavisworks(stream, name)) return [];
            stream.Position = 0;
            retryNonTriangles = true;
            usePages = false;
        }
#endif
        using var triangleScratch = revit && !family && useScratch ? OpenReaderScratch(triangles: true) : null;
        var (document, diagnostics) = extension switch
        {
            ".rvt" or ".rfa" => ReadRvt(stream, name, triangleScratch),
#if !FAST_RVT_READER
            ".nwc" or ".nwd" => ReadNwc(stream, name, retryNonTriangles),
#endif
            _ => throw new InvalidDataException("chooseRvtNwc"),
        };

        var scene = document.Scene;
        // The saved type may show nothing while the page computes the others.
        if (scene.Instances.Count == 0 && document.FamilyTypes?.Program is null)
            throw new InvalidDataException("view.noGeometry");

        ReportDiagnostics(
            diagnostics.Count(d => d.Severity == SceneSeverity.Warning),
            diagnostics.Count(d => d.Severity == SceneSeverity.Error));
        ReportScene(scene.Elements.Count, scene.Instances.Count, scene.Geometries.Count);

#if LOCAL_MESH_PAGES
        if (usePages && !family && scene.Geometries.All(geometry => geometry.Topology == SceneTopology.Triangles))
        {
            // The page opens on the cluster source. The same scratch stream then leads to the file of the properties.
            WriteCluster(document);
            using var properties = new BufferedStream(new BrowserScratchStream(), 64 * 1024);
            ClusterSourceWriter.WriteProperties(document, properties);
            return [];
        }
#endif

        using var html = new MemoryStream();
        HtmlViewerExporter.Export(document, html);
        return html.ToArray();
    }

#if LOCAL_MESH_PAGES
    private static void WriteCluster(ViewerDocument document)
    {
        long triangles;
        using (var cluster = new BufferedStream(new BrowserScratchStream(), 64 * 1024))
            triangles = ClusterSourceWriter.Export(document, cluster, new HtmlViewerOptions { IncludeProperties = false });
        ReportCluster(triangles);
    }
#endif

#if BROWSER_THREADS
    [JSImport("reportHtml", "viewer")]
    private static partial void ReportHtml(byte[] html);
#endif

#if BROWSER_THREADS || NATIVE_AOT_READER
    [JSImport("reportFailure", "viewer")]
    private static partial void ReportFailure(string detail, bool parallelFailure);
#endif

    [JSImport("reportScene", "viewer")]
    private static partial void ReportScene(int elements, int instances, int geometries);

    [JSImport("resetPartitionScratch", "viewer")]
    private static partial void ResetPartitionScratch();

#if LOCAL_MESH_PAGES
    [JSImport("reportCluster", "viewer")]
    private static partial void ReportCluster([JSMarshalAs<JSType.Number>] long triangles);
#endif

    // The reader appends to its scratch, extends reserved slots of many records in turn and reads back at random, and
    // every call to the scratch stream crosses into JS. A 64 KiB BufferedStream reads its whole buffer for each small
    // read it misses and writes out what it holds whenever the reader moves elsewhere; a few cached pages keep both
    // the calls and the bytes moved far lower (see ScratchPageStream). Most requests are smaller than 1 KB and far from
    // each other, so pages of 64 KB move twice the bytes that pages of 16 KB do.
    private const int ReaderScratchPageBytes = 16 * 1024;
    private const int ReaderScratchPages = 256;

    private static Stream OpenReaderScratch(bool triangles) =>
        new ScratchPageStream(new BrowserScratchStream(triangles ? BrowserScratch.Triangles : BrowserScratch.Partitions), ReaderScratchPageBytes, ReaderScratchPages);

    private static (ViewerDocument, IReadOnlyList<SceneDiagnostic>) ReadRvt(Stream stream, string name, Stream? triangleScratch)
    {
#if RVT_PARTITION_SCRATCH
        bool releasePartitions = triangleScratch != null;
#endif
        var options = new RvtSceneOptions
        {
            ModelKey = name,
            ReadProgress = new InlineProgress<RvtReadProgress>(ReportRvtProgress),
#if RVT_PARTITION_SCRATCH
            ReadSourceSceneGeometry = true,
            MeshProgress = new InlineProgress<(int Completed, int Total)>(update =>
            {
                // The reader has disposed its partition stream before mesh extraction starts.
                if (releasePartitions)
                {
                    ResetPartitionScratch();
                    releasePartitions = false;
                }
                ReportRvtMeshProgress(update);
            }),
            CreatePartitionScratch = triangleScratch == null ? null : () => OpenReaderScratch(triangles: false),
#endif
        };
        if (RevitFamily.Is(name)) RevitFamily.Configure(options);
#if RVT_PARTITION_SCRATCH
        var result = triangleScratch == null
            ? RvtSceneReader.ReadStream(stream, options)
            : RvtSceneReader.ReadStream(stream, options, triangleScratch);
#else
        var result = RvtSceneReader.ReadStream(stream, options);
#endif
        return (RevitFamily.Document(result), result.Diagnostics);
    }

    private static void ReportRvtMeshProgress((int Completed, int Total) update)
    {
        if (update.Total == 0) return;
        int percent = 92 + (int)(3L * update.Completed / update.Total);
        ReportProgress(percent, "view.rvtScene", update.Completed, update.Total);
    }

#if LOCAL_MESH_PAGES && !FAST_RVT_READER
    // A larger file may not fit in the browser's memory at once. site.js sends such an NWD here too (isLargeNavisworks in formats.js).
    private const long LargeNavisworksBytes = 32L * 1024 * 1024;
    // Only retry a moderately sized input, and bound its inflated streams separately (see ReadNwc).
    private const long MaxNonTriangleRetryBytes = 64L * 1024 * 1024;

    private static bool ReadLargeNavisworks(Stream stream, string name)
    {
        ReportProgress(8, "view.nwcContainer");
        using var geometry = OpenReaderScratch(triangles: true);
        NwcSceneResult result;
        SceneDocument? lastPart = null;
        using (var properties = new BufferedStream(new BrowserScratchStream(BrowserScratch.Properties), 64 * 1024))
        {
            // The total also counts the geometry that has already gone to the scratch, so it says nothing about the memory in use.
            // The 4 GiB WebAssembly heap is the bound, and running out of it is reported as view.memory.
            var options = new NwcSceneOptions { ModelKey = name, PreserveGeometry = true, MaxTotalDecompressedBytes = long.MaxValue };
            result = NwcSceneReader.ReadLarge(stream, options, geometry,
                part =>
                {
                    ReportProgress(72, "view.nwcProperties");
                    ClusterSourceWriter.WriteProperties(new ViewerDocument(part), properties);
                    lastPart = part;
                },
                new InlineProgress<NwcProgress>(ReportNwcProgress));
            // The paged tree is flat. Keep the streamed owner links alongside the property rows, not in memory.
            // A whole-document callback already sends the ordinary scene, whose ParentId is a general tree link.
            bool streamed = !ReferenceEquals(lastPart, result.Document);
            if (streamed)
            {
                using var writer = new BinaryWriter(properties, System.Text.Encoding.UTF8, leaveOpen: true);
                foreach (var element in result.Document.Elements)
                {
                    if (element.ParentId is not long owner) continue;
                    writer.Write(element.Id);
                    writer.Write(0); // A zero JSON length introduces an owner ID instead.
                    writer.Write(owner);
                }
            }
            // Rows the pages cannot draw (no geometry, or only lines and points) can double their list, which has a size
            // limit. This applies to the whole-document callback too, which is used when the cache has no tree.
            var meshes = result.Document.Geometries.Where(g => g.Topology == SceneTopology.Triangles).Select(g => g.Id).ToHashSet();
            var drawn = result.Document.Instances.Where(i => meshes.Contains(i.GeometryId)).Select(i => i.ElementId).ToHashSet();
            result.Document.Elements.RemoveAll(element => !drawn.Contains(element.Id));
            if (streamed)
            {
                // The owner links above lead to the owners now.
                foreach (var element in result.Document.Elements) element.ParentId = null;
            }
            else
            {
                // Keep the general tree, but do not point at a row that was removed.
                var kept = result.Document.Elements.Select(element => element.Id).ToHashSet();
                foreach (var element in result.Document.Elements)
                    if (element.ParentId is long parent && !kept.Contains(parent)) element.ParentId = null;
            }
        }

        var scene = result.Document;
        if (scene.Instances.Count == 0) throw new InvalidDataException("view.noGeometry");
        if (!scene.Geometries.Any(g => g.Topology == SceneTopology.Triangles))
        {
            if (stream.Length > MaxNonTriangleRetryBytes) throw new InvalidDataException("view.pagedNonTriangles");
            return false;
        }
        // The pages hold triangles only, so lines and points are reported as missing.
        int undrawn = scene.Geometries.Any(g => g.Topology != SceneTopology.Triangles) ? 1 : 0;
        if (result.MetresPerUnit is null) ReportUnknownLengthUnit();
        ReportDiagnostics(result.Diagnostics.Count(d => d.Severity == SceneSeverity.Warning) + undrawn,
            result.Diagnostics.Count(d => d.Severity == SceneSeverity.Error));
        ReportScene(scene.Elements.Count, scene.Instances.Count, scene.Geometries.Count);
        WriteCluster(new ViewerDocument(scene));
        return true;
    }
#endif

#if !FAST_RVT_READER
    private static (ViewerDocument, IReadOnlyList<SceneDiagnostic>) ReadNwc(Stream stream, string name, bool retryNonTriangles)
    {
        ReportProgress(8, "view.nwcContainer");
        NwcDocument document;
        try
        {
            var options = new NwcReaderOptions { KeepStreamCatalog = false };
            if (retryNonTriangles) options.MaxTotalDecompressedBytes = 128L * 1024 * 1024;
            document = NwcDocument.Open(stream, options, Path.GetFileNameWithoutExtension(name),
                new InlineProgress<NwcProgress>(ReportNwcProgress), default);
        }
        catch (InvalidDataException error) when (retryNonTriangles)
        {
            // The streamed read already found geometry, but it cannot be paged and the ordinary read failed.
            throw new InvalidDataException("view.pagedNonTriangles", error);
        }
        var result = NwcSceneReader.Read(document, new NwcSceneOptions { ModelKey = name, PreserveGeometry = true });
        if (result.MetresPerUnit is null) ReportUnknownLengthUnit();
        return (new ViewerDocument(result.Document), [.. document.Diagnostics.Select(ToSceneDiagnostic), .. result.Diagnostics]);
    }

    private static SceneDiagnostic ToSceneDiagnostic(NwcDiagnostic diagnostic) => new(
        diagnostic.Severity == NwcDiagnosticSeverity.Error ? SceneSeverity.Error : SceneSeverity.Warning,
        diagnostic.Code, diagnostic.Message);

    [JSImport("reportUnknownLengthUnit", "viewer")]
    private static partial void ReportUnknownLengthUnit();
#endif

    private static void ReportRvtProgress(RvtReadProgress update)
    {
#if NATIVE_AOT_READER
        // The tables have grown past many large arrays by now, and the holes these left are never filled. The next full
        // collection closes them. On a model near the memory limit that is several hundred megabytes.
        if (update.Completed == 0 && update.Phase is "build-model" or "finalize-model")
            System.Runtime.GCSettings.LargeObjectHeapCompactionMode = System.Runtime.GCLargeObjectHeapCompactionMode.CompactOnce;
        // The tables of the record walk are garbage when the first element is built, more than a gigabyte on a large model. Left to
        // itself the collector may come for them only after the memory has run out.
        if (update is { Phase: "build-model", Completed: 0, Total: > 0 })
            GC.Collect(GC.MaxGeneration, GCCollectionMode.Forced, blocking: true, compacting: true);
#endif
#if POOLED_BROWSER_GC
        if (update.Completed == 0 && update.Phase is "build-model" or "finalize-model")
        {
            GC.Collect(GC.MaxGeneration, GCCollectionMode.Forced, blocking: true, compacting: true);
            UpdateGcProfile(update.Phase, update.Total);
        }
#endif
        // Stage ranges approximate overall work. Only the counters within a stage are measured.
        switch (update.Phase)
        {
            case "metadata":
                ReportProgress(8, "view.metadata");
#if POOLED_BROWSER_GC && !FAST_RVT_READER
                if (update.Elements is int elements) ReportElementTable(elements);
#endif
                break;
            case "partitions":
                ReportProgress(Within(10, 19, update), "view.partitions", update.Completed, update.Total);
                break;
            case "class-schema": ReportProgress(20, "phase.class-schema"); break;
            case "element-records":
                ReportProgress(Within(25, 30, update), update.Total == 0 ? "phase.element-records" : "view.records",
                    update.Completed, update.Total);
                break;
            case "element-blocks":
#if RVT_PARTITION_SCRATCH
                if (update.GeometryBlocks is { } geometry)
                {
                    double pass = update.Completed + geometry.Completed / (double)geometry.Total;
                    int percent = 31 + (int)(15 * pass / update.Total);
                    ReportProgress(percent, "view.geometry", geometry.Completed, geometry.Total);
                }
                else
#endif
                    ReportProgress(Within(31, 46, update), "view.blocks", update.Completed, update.Total);
                break;
            case "parameter-stream":
                ReportProgress(Within(47, 63, update), update.Total > 0 ? "view.paramCount" : "phase.parameter-stream",
                    ToMiB(update.Completed), ToMiB(update.Total));
                break;
            case "recover-geometry":
#if RVT_PARTITION_SCRATCH
                if (update.GeometryBlocks is { } recovered)
                {
                    var (percent, stage) = update.Completed switch
                    {
                        2 => (66, "view.decodeFound"),
                        3 => (67, "view.wallGeometry"),
                        _ => (64, "view.decodeGeometry"),
                    };
                    if (recovered.Completed == recovered.Total) percent++;
                    ReportProgress(percent, stage, recovered.Completed, recovered.Total);
                }
                else
#endif
                {
                    switch (update.Completed)
                    {
                        case 0: ReportProgress(64, "phase.recover-geometry"); break;
                        case 1: ReportProgress(65, "view.seekGeometry"); break;
                        case 2: ReportProgress(66, "view.decodeFound"); break;
                        case 3: ReportProgress(67, "view.wallGeometry"); break;
                    }
                }
                break;
            case "element-properties":
                ReportProgress(Within(68, 74, update), update.Total == 0 ? "phase.element-properties" : "view.properties",
                    update.Completed, update.Total);
                break;
            case "build-model":
                ReportProgress(Within(75, 87, update), update.Total > 0 ? "view.buildModel" : "phase.build-model",
                    update.Completed, update.Total);
                break;
            case "finalize-model":
                switch (update.Completed)
                {
                    case 0: ReportProgress(88, "view.linkTypes"); break;
                    case 1: ReportProgress(88, "view.modelValues"); break;
                    case 2: ReportProgress(89, "view.derivedProperties"); break;
                    case 3: ReportProgress(89, "view.phasesLevels"); break;
                    case 4: ReportProgress(90, "view.systemNames"); break;
                    case 5: ReportProgress(90, "view.resolveRefs"); break;
                    case 6: ReportProgress(91, "view.unitsCoordinates"); break;
                }
                break;
            case "complete": ReportProgress(92, "view.prepareScene"); break;
        }
    }

#if POOLED_BROWSER_GC
    [JSImport("updateGcProfile", "viewer")]
    private static partial void UpdateGcProfile(string phase, [JSMarshalAs<JSType.Number>] long total);
#endif

#if POOLED_BROWSER_GC && !FAST_RVT_READER
    // Only the main reader can restart with a stricter heap. The fast reader's
    // progress schema has no element count.
    [JSImport("reportElementTable", "viewer")]
    private static partial void ReportElementTable(int elements);
#endif

    private static double ToMiB(long bytes) => bytes / (1024d * 1024d);

    private static int Within(int start, int end, RvtReadProgress update) => update.Total == 0
        ? start
        : start + (int)((end - start) * (update.Completed / (double)update.Total));

#if !FAST_RVT_READER
    private static void ReportNwcProgress(NwcProgress update)
    {
        switch (update.Phase)
        {
            case "read-container": ReportProgress(23, "view.nwcGeometry"); break;
            case "read-geometry": ReportProgress(72, "view.nwcProperties"); break;
            case "open": ReportProgress(92, "view.nwcScene"); break;
        }
    }
#endif

    private sealed class InlineProgress<T>(Action<T> report) : IProgress<T>
    {
        public void Report(T value) => report(value);
    }

    [JSImport("readRange", "viewer")]
    private static partial void ReadRange(
        [JSMarshalAs<JSType.Number>] long offset,
        [JSMarshalAs<JSType.MemoryView>] Span<byte> destination);

    [JSImport("reportProgress", "viewer")]
    private static partial void ReportProgress(int percent, string key, double completed = 0, double total = 0);

    [JSImport("reportDiagnostics", "viewer")]
    private static partial void ReportDiagnostics(int warnings, int errors);
}
