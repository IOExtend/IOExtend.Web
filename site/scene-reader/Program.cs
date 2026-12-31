using System.Runtime.InteropServices.JavaScript;
using System.Runtime.Versioning;
using DwgIO;
using DwgIO.Dxf;
using DwgIO.Scene;
using IfcIO;
using IfcIO.Scene;
using IOScene;
using IOScene.Formats;
using IOViewer.Exporters;
using IOViewer.Importers;
using IOViewer.Model;
using NwcIO;
using NwcIO.Model;
using NwcIO.Scene;
using PclIO;
using PclIO.Export;
using PclIO.Formats.Ept;
using PclIO.Formats.Faro;
using PclIO.Formats.Leica;
using PclIO.Formats.Potree;
using PclIO.Formats.Tiles3d;
using PclIO.Scene;
using PlaIO.Scene;
using TdbIO;
using TdbIO.Scene;

/// <summary>Reads the formats of every IOExtend engine except Revit and writes the viewer page or an export file.</summary>
[SupportedOSPlatform("browser")]
internal static partial class Program
{
    private const int MaxPoints = 1_000_000;
    // Each file write crosses into JavaScript.
    private const int BufferSize = 64 * 1024;

    // Match NwcIO's native source extensions. Other selected files are skipped, not missing a cache.
    private static readonly HashSet<string> NativeNavisworksExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".rvt", ".rfa", ".rte", ".dwg", ".dxf", ".dwf", ".dwfx", ".dgn", ".prp", ".prw", ".ifc", ".skp", ".3ds", ".prj",
        ".fbx", ".rvm", ".stp", ".step", ".igs", ".iges", ".ipt", ".iam", ".ipj", ".jt", ".sat", ".sab", ".prt", ".asm",
        ".sldprt", ".sldasm", ".catpart", ".catproduct", ".cgr", ".model", ".session", ".exp", ".3dm", ".stl", ".wrl",
        ".wrz", ".x_t", ".x_b", ".xpr", ".xas", ".neu", ".g", ".dri", ".man", ".zfc", ".zfs", ".vue", ".obj",
    };

    private static void Main() { }

    /// <summary>Writes the model in a format that wwwroot/formats.js offers for it and returns what the engine reports.</summary>
    [JSExport]
    internal static string Write(string path, string format, string output, string[] selectedPaths, bool faroFolder)
    {
        var messages = (format, faroFolder ? "" : Path.GetExtension(path).ToLowerInvariant()) switch
        {
            ("html" or "glb" or "obj" or "scene", _) => WriteScene(path, format, output, selectedPaths, faroFolder),
            ("dxf", _) => WriteDrawing(path, output),
            (_, ".db1") => WriteTekla(path, format, output),
            (_, ".nwf" or ".nwl") => WriteAssembly(path, format, output, selectedPaths),
            _ => WritePoints(path, format, output, faroFolder),
        };
        return string.Join('\n', messages.Distinct().Take(30));
    }

    private static IEnumerable<string> WriteScene(string path, string format, string output, string[] selectedPaths, bool faroFolder)
    {
        var options = new HtmlViewerOptions { Title = faroFolder ? Path.GetFileName(path) : Path.GetFileNameWithoutExtension(path) };
        bool forViewer = format == "html";
        var (viewer, diagnostics) = faroFolder ? ReadPoints(path, forViewer, faroFolder) : Read(path, options, forViewer, selectedPaths);
        if (string.IsNullOrEmpty(viewer.Scene.Title)) viewer.Scene.Title = options.Title;

        ReportScene(viewer.Scene.Elements.Count, viewer.Scene.Instances.Count, viewer.Scene.Geometries.Count,
            diagnostics.Count(d => d.Severity == SceneSeverity.Warning),
            diagnostics.Count(d => d.Severity == SceneSeverity.Error),
            HasMissingFiles(path, diagnostics));
        if (viewer.Scene.Instances.Count == 0 && (format != "html" || viewer.Annotations.Count == 0)) throw NoGeometry();

        using var file = File.Create(output, BufferSize);
        switch (format)
        {
            case "glb":
                GlbSceneWriter.Write(viewer.Scene, file);
                break;
            case "obj":
                using (var text = new StreamWriter(file)) ObjSceneWriter.Write(viewer.Scene, text);
                break;
            case "scene":
                SceneJson.Write(viewer.Scene, file);
                break;
            default:
                using (var geometry = new FileStream(output + ".geometry", FileMode.Create, FileAccess.ReadWrite))
                {
                    options.BinaryScratch = geometry;
                    HtmlViewerExporter.Export(viewer, file, options);
                }
                break;
        }
        return diagnostics.Select(diagnostic => diagnostic.Message);
    }

    private static InvalidDataException NoGeometry() => new("view.noGeometry");

    private static IEnumerable<string> WriteDrawing(string path, string output)
    {
        var drawing = DwgDocument.Open(path);
        using var file = File.Create(output, BufferSize);
        var result = DwgDxfExporter.WriteDrawing(drawing, file);
        if (result.Written == 0) throw NoGeometry();
        return [.. result.SkippedByType.Select(skip => $"Skipped {skip.Count} {skip.TypeName}: {skip.Reason}"), .. drawing.Diagnostics];
    }

    private static IEnumerable<string> WriteTekla(string path, string format, string output)
    {
        var database = (Db1Document)TdbFile.Open(path);
        var model = database.ReadModel();
        model.ValidateFiniteNumbers();
        var messages = new List<string>();
        using var file = File.Create(output, BufferSize);
        if (format == "full") model.WriteJson(file);
        else
        {
            model.WriteIfc(file, new TeklaIfcExportOptions
            {
                ReportGeometry = counts =>
                {
                    if (counts.ProxyBoxCount > 0) messages.Add($"{counts.ProxyBoxCount} of {counts.PartCount} parts are written as boxes.");
                    if (counts.MissingBodyCount > 0) messages.Add($"{counts.MissingBodyCount} of {counts.PartCount} parts have no geometry.");
                },
            });
        }
        return [.. messages, .. database.Warnings];
    }

    private static IEnumerable<string> WriteAssembly(string path, string format, string output, string[] selectedPaths)
    {
        var (assembly, diagnostics) = OpenAssembly(path, selectedPaths);
        using var file = File.Create(output, BufferSize);
        using var text = new IfcProductCountingWriter(file);
        assembly.SaveIfc(text, new NwcIfcExportOptions
        {
            SchemaVersion = format == "ifc4" ? NwcIfcSchemaVersion.Ifc4 : NwcIfcSchemaVersion.Ifc2x3,
        });
        int sourceMeshes = assembly.Models.Sum(model => model.Meshes.Count);
        int omitted = sourceMeshes - text.ProductCount;
        ReportScene(text.ProductCount, text.ProductCount, text.ProductCount,
            diagnostics.Count(d => d.Severity == SceneSeverity.Warning) + (omitted > 0 ? 1 : 0),
            diagnostics.Count(d => d.Severity == SceneSeverity.Error), HasMissingFiles(path, diagnostics));
        if (text.ProductCount == 0) throw NoGeometry();
        var messages = diagnostics.Select(diagnostic => diagnostic.Message);
        return omitted <= 0 ? messages : messages.Prepend($"Skipped {omitted} of {sourceMeshes} source meshes without IFC triangle geometry.");
    }

    // NwcIO's assembly writer emits one product definition shape per mesh it writes. Count the
    // entity names in the streaming writer, not the contents of quoted values or a copy of the file.
    private sealed class IfcProductCountingWriter(Stream stream) : StreamWriter(stream)
    {
        private bool entityNameNext;
        internal int ProductCount { get; private set; }

        public override void Write(char value)
        {
            entityNameNext = value == '=';
            base.Write(value);
        }

        public override void Write(string? value)
        {
            if (entityNameNext && value == "IFCPRODUCTDEFINITIONSHAPE") ProductCount++;
            entityNameNext = false;
            base.Write(value);
        }
    }

    private static IEnumerable<string> WritePoints(string path, string format, string output, bool faroFolder)
    {
        var options = new PclReadOptions { MaxDegreeOfParallelism = 1 };
        using var cloud = OpenPoints(path, faroFolder, options);
        using var file = File.Create(output, BufferSize);
        using var text = new StreamWriter(file) { NewLine = "\n" };
        long skipped = 0;
        long count = format switch
        {
            "las" => PclLasExporter.Export(cloud, file, options, out skipped),
            "laz" => PclLazExporter.Export(cloud, file, options, out skipped),
            "e57" => PclE57Exporter.Export(cloud, file, options, out skipped),
            "ply" => PclPlyExporter.Export(cloud, file, options, out skipped),
            "pcd" => PclPcdExporter.Export(cloud, file, options, out skipped),
            "xyz" => PclXyzExporter.Export(cloud, text, options, out skipped),
            "pts" => PclPtsExporter.Export(cloud, text, options, out skipped),
            _ => throw new ArgumentOutOfRangeException(nameof(format)),
        };
        if (count == 0) throw NoGeometry();
        return skipped == 0 ? cloud.Warnings : [$"Skipped {skipped} points without finite coordinates.", .. cloud.Warnings];
    }

    private static (ViewerDocument, IReadOnlyList<SceneDiagnostic>) Read(string path, HtmlViewerOptions options, bool forViewer, string[] selectedPaths) =>
        Path.GetExtension(path).ToLowerInvariant() switch
        {
            ".nwd" => ReadNwd(path),
            ".nwf" or ".nwl" => ReadAssembly(path, selectedPaths),
            ".ifc" or ".ifczip" => ReadIfc(path),
            ".dwg" => ReadDwg(path, options, forViewer),
            ".db1" => ReadTekla(path),
            ".pln" or ".pla" or ".bpn" => ReadArchicad(path),
            ".glb" => (GlbViewerImporter.Load(path), []),
            ".obj" => (ObjViewerImporter.Load(path), []),
            ".json" when !IsDataset(path) => (JsonViewerImporter.Load(path), []),
            _ => ReadPoints(path, forViewer),
        };

    private static bool IsDataset(string path) =>
        Path.GetFileName(path).ToLowerInvariant() is "cloud.js" or "metadata.json" or "ept.json" or "tileset.json";

    // The generic probe can fail on long manifests in AOT. Opening the folder can select a different dataset.
    private static PclDocument OpenPoints(string path, bool faroFolder, PclReadOptions? options = null)
    {
        try
        {
            return faroFolder ? FaroFlsDocument.Open(path, options) : Path.GetFileName(path).ToLowerInvariant() switch
            {
                "cloud.js" or "metadata.json" => PotreeDocument.Open(path, options),
                "ept.json" => EptDocument.Open(path, options),
                "tileset.json" => Tiles3dDocument.Open(path, options),
                _ => PclFile.Open(path, options),
            };
        }
        // A PTG file is a scan or a list of scans, so only opening it tells whether it needs the others.
        catch (FileNotFoundException error) when (Path.GetExtension(path).Equals(".ptg", StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidDataException("view.missingFiles", error);
        }
    }

    private static (ViewerDocument, IReadOnlyList<SceneDiagnostic>) ReadNwd(string path)
    {
        var document = NwcDocument.Open(path, new NwcReaderOptions { KeepStreamCatalog = false });
        var result = NwcSceneReader.Read(document,
            new NwcSceneOptions { ModelKey = Path.GetFileName(path), PreserveGeometry = true });
        if (result.MetresPerUnit is null) ReportUnknownLengthUnit();
        return (new ViewerDocument(result.Document), [.. document.Diagnostics.Select(ToScene), .. result.Diagnostics]);
    }

    [JSImport("reportUnknownLengthUnit", "scene")]
    private static partial void ReportUnknownLengthUnit();

    private static (NwcAssembly Assembly, IReadOnlyList<SceneDiagnostic> Diagnostics) OpenAssembly(string path, string[] selectedPaths)
    {
        var options = new NwcReaderOptions { KeepStreamCatalog = false };
        if (Path.GetExtension(path).Equals(".nwf", StringComparison.OrdinalIgnoreCase))
        {
            var federation = NwcAssembly.OpenNwf(path, options);
            return (federation, [.. Diagnostics(federation)]);
        }

        // The mount resolves stated paths without a global search for NWL. A moved basename is a separate fallback.
        var byName = new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase);
        foreach (var selected in selectedPaths)
        {
            var name = Path.GetFileName(selected).Normalize();
            if (!byName.TryAdd(name, selected)) byName[name] = null;
        }

        var folder = Path.GetDirectoryName(path)!;
        // A numbered folder for a duplicate loose list is only a picker label, not its relative path base.
        if (CanonicalInputFile(path, allowSynthetic: false) is null) folder = Path.GetDirectoryName(folder)!;
        var models = new List<string>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var diagnostics = new List<SceneDiagnostic>();
        bool missingCache = false;
        foreach (var raw in File.ReadLines(path))
        {
            var line = Environment.ExpandEnvironmentVariables(raw.Trim()).Replace('\\', '/');
            if (line.Length == 0) continue;
            var model = Resolve(line);
            if (model is null) diagnostics.Add(new(SceneSeverity.Warning, "missing-xref", $"NWL entry not found: {raw.Trim()}"));
            else if (seen.Add(model)) models.Add(model);
        }

        if (models.Count == 0 && diagnostics.Count != 0) throw new InvalidDataException("view.missingFiles");
        var list = Path.Combine(Path.GetTempPath(), Path.GetFileName(path));
        File.WriteAllLines(list, models);
        try
        {
            var assembly = NwcAssembly.OpenNwl(list, options);
            // A native entry appends '.nwc' inside NwcIO, even if the mounted cache has a differently cased suffix.
            var unique = assembly.Models.DistinctBy(model =>
                model.GetLoadedPath() is { } loaded ? CanonicalInputFile(loaded, allowSynthetic: true) ?? loaded : null, StringComparer.Ordinal).ToArray();
            var resolved = unique.Length == assembly.Models.Count ? assembly : NwcAssembly.Create(assembly.Name, unique);
            diagnostics.AddRange(resolved.Models.SelectMany(model => model.Diagnostics).Concat(assembly.Diagnostics).Select(ToScene));
            return (resolved, diagnostics);
        }
        catch (FileNotFoundException error) when (error.FileName == list && (diagnostics.Count != 0 || missingCache))
        {
            throw new InvalidDataException("view.missingFiles", error);
        }
        finally { File.Delete(list); }

        string? Resolve(string line)
        {
            // Both rooted and drive-relative Windows paths refer to a drive the mount cannot represent.
            bool hasDrive = line.Length >= 2 && char.IsAsciiLetter(line[0]) && line[1] == ':';
            bool foreign = hasDrive || line.StartsWith("//", StringComparison.Ordinal);
            var stated = foreign ? null : Path.GetFullPath(line, folder);
            var name = Path.GetFileName(stated ?? (hasDrive ? line[2..] : line));
            var extension = Path.GetExtension(name).ToLowerInvariant();
            if (extension is ".nwl" or ".nwf") return stated ?? line; // NwcIO reports nested projects as skipped.
            bool native = NativeNavisworksExtensions.Contains(extension);
            if (stated is not null && CanonicalInputFile(stated, allowSynthetic: false) is { } exact) return CheckSource(exact, native);
            // Keep the native extension so OpenNwl checks whether the cache was made from this source.
            if (native && stated is not null && CanonicalInputFile(Path.ChangeExtension(stated, ".nwc"), allowSynthetic: false) is { } beside)
                return Path.ChangeExtension(beside, extension);
            if (byName.TryGetValue(name.Normalize(), out var moved)) return moved is null ? null : CheckSource(moved, native);
            if (native && byName.GetValueOrDefault(Path.ChangeExtension(name, ".nwc").Normalize()) is { } movedCache)
                return Path.ChangeExtension(movedCache, extension);
            return null;
        }

        string CheckSource(string source, bool native)
        {
            // Only test for presence here; NwcIO still checks readability and provenance.
            if (native && CanonicalInputFile(Path.ChangeExtension(source, ".nwc"), allowSynthetic: false) is null) missingCache = true;
            return source;
        }
    }

    private static (ViewerDocument, IReadOnlyList<SceneDiagnostic>) ReadAssembly(string path, string[] selectedPaths)
    {
        var (assembly, diagnostics) = OpenAssembly(path, selectedPaths);
        var result = NwcSceneReader.Read(assembly);
        return (new ViewerDocument(result.Document), [.. diagnostics, .. result.Diagnostics]);
    }

    private static bool HasMissingFiles(string path, IReadOnlyList<SceneDiagnostic> diagnostics)
    {
        bool nwl = Path.GetExtension(path).Equals(".nwl", StringComparison.OrdinalIgnoreCase);
        // NWL resolves every path before calling NwcIO. Its unresolved warning can also mean a present cache was unreadable.
        return diagnostics.Any(d => d.Code is "missing-xref" or "missing-catalog"
            || d.Code == (nwl ? "NwfCacheMissing" : "NwfUnresolvedXref"));
    }

    private static IEnumerable<SceneDiagnostic> Diagnostics(NwcAssembly assembly) =>
        assembly.Models.SelectMany(model => model.Diagnostics).Concat(assembly.Diagnostics).Select(ToScene);

    private static SceneDiagnostic ToScene(NwcDiagnostic diagnostic) => new(
        diagnostic.Severity == NwcDiagnosticSeverity.Error ? SceneSeverity.Error : SceneSeverity.Warning,
        diagnostic.Code, diagnostic.Message);

    private static (ViewerDocument, IReadOnlyList<SceneDiagnostic>) ReadIfc(string path)
    {
        var model = IfcModel.Open(path);
        var result = IfcSceneReader.Read(model, new IfcSceneOptions { ModelKey = Path.GetFileName(path) });
        var partial = model.GeometryImportWarnings.Concat(model.BooleanImportWarnings)
            .Select(warning => new SceneDiagnostic(SceneSeverity.Warning, "partial-geometry", warning));
        return (new ViewerDocument(result.Document), [.. partial, .. result.Diagnostics]);
    }

    private static (ViewerDocument, IReadOnlyList<SceneDiagnostic>) ReadDwg(string path, HtmlViewerOptions options, bool forViewer)
    {
        var result = DwgSceneReader.Read(path, new DwgSceneOptions
        {
            UseDrawingUnits = true,
            ResolveXrefs = true,
            // As in the engine's own tool, an exported model keeps hidden objects and leaves out the paper sheets.
            HideInvisibleEntities = forViewer,
            HideInvisibleLayers = forViewer,
            IncludePaperSpace = forViewer,
        });
        // A drawing with layouts, or without height, opens as a drawing and not as a model.
        bool flat = result.Sheets.Count > 0 || IsFlat(result.Document);
        options.Initial2DMode = flat;
        var viewer = new ViewerDocument(result.Document)
        {
            InitialSheetKey = flat ? result.InitialSheetKey
                : result.Sheets.FirstOrDefault(sheet => sheet.IsModelSpace)?.Key ?? result.InitialSheetKey,
        };
        viewer.Annotations.AddRange(result.Annotations.Select(text => new ViewerAnnotation
        {
            Text = text.Text,
            Position = text.Position,
            Height = text.Height,
            RotationRadians = text.RotationRadians,
            Width = text.Width,
            Attachment = text.Attachment,
            Color = text.Color,
            ElementId = text.ElementId,
            SheetKey = text.SheetKey,
        }));
        viewer.Sheets.AddRange(result.Sheets.Select(sheet => new ViewerSheet
        {
            Key = sheet.Key,
            Name = sheet.Name,
            IsModelSpace = sheet.IsModelSpace,
            Is2D = !sheet.IsModelSpace || flat,
            BackgroundColor = sheet.IsModelSpace ? "#14171c" : "#ffffff",
            PaperBounds = sheet.PaperBounds,
            ElementIds = sheet.ElementIds,
        }));
        return (viewer, result.Diagnostics);
    }

    private static bool IsFlat(SceneDocument scene)
    {
        double min = double.PositiveInfinity, max = double.NegativeInfinity;
        foreach (var vertex in scene.Geometries.SelectMany(geometry => geometry.Vertices))
        {
            min = Math.Min(min, vertex.Z);
            max = Math.Max(max, vertex.Z);
        }
        return max - min <= 1e-3;
    }

    private static (ViewerDocument, IReadOnlyList<SceneDiagnostic>) ReadTekla(string path)
    {
        var folder = Path.GetDirectoryName(path)!;
        var diagnostics = new List<SceneDiagnostic>();
        var options = new TdbSceneOptions
        {
            ModelKey = Path.GetFileName(path),
            IncludeReferenceModels = true,
            ReferenceModelDirectory = folder,
        };
        // The database names the profiles and shapes of its parts; their geometry is in the catalogs of the model folder.
        var profiles = Path.Combine(folder, "profdb.bin");
        bool hasProfiles = File.Exists(profiles);
        if (hasProfiles) ReadCatalog(() => options.ProfileCatalog = TdbFile.Open(profiles) as ProfileCatalogDocument);
        if (Directory.Exists(Path.Combine(folder, "Shapes")))
            ReadCatalog(() => options.ShapeCatalog = ShapeCatalog.OpenSearchPath([folder]));

        var result = TdbSceneReader.Read(path, options);
        if (result.ProxyBoxCount > 0 && !hasProfiles)
            diagnostics.Add(new(SceneSeverity.Warning, "missing-catalog", "The profile catalog is not in the model folder."));
        return (new ViewerDocument(result.Document), [.. diagnostics, .. result.Diagnostics]);

        void ReadCatalog(Action read)
        {
            try { read(); }
            catch (Exception error) when (error is IOException or InvalidDataException or NotSupportedException)
            {
                diagnostics.Add(new(SceneSeverity.Warning, "catalog", error.Message));
            }
        }
    }

    private static (ViewerDocument, IReadOnlyList<SceneDiagnostic>) ReadArchicad(string path)
    {
        var result = PlaSceneReader.Read(path);
        return (new ViewerDocument(result.Document), result.Diagnostics);
    }

    private static (ViewerDocument, IReadOnlyList<SceneDiagnostic>) ReadPoints(string path, bool forViewer, bool faroFolder = false)
    {
        using var cloud = OpenPoints(path, faroFolder);
        long count = (cloud as LgsxDocument)?.GetEncodedPointCount() ?? cloud.TotalPointCount;
        bool showIntensity = cloud.Kind is PclFileKind.LeicaLgsx or PclFileKind.LeicaLgs;
        var colors = new Dictionary<int, List<byte>>();
        var colored = new HashSet<int>();
        var result = PclSceneReader.Read(cloud, new PclSceneOptions
        {
            ModelKey = Path.GetFileName(path),
            MaxPoints = MaxPoints,
            // The reader takes points in file order, so without a step a large project would show its first scans only.
            SubsampleStep = (int)Math.Clamp(Math.Ceiling(count / (double)MaxPoints), 1, int.MaxValue),
            MaxDegreeOfParallelism = 1,
            PointObserver = forViewer ? (geometry, point) =>
            {
                if (!colors.TryGetValue(geometry, out var bytes)) colors[geometry] = bytes = [];
                var color = new PclColor(204, 204, 204);
                if (point.Color is { } own)
                {
                    color = own;
                    colored.Add(geometry);
                }
                else if (showIntensity && point.Intensity is { } intensity && float.IsFinite(intensity))
                {
                    byte grey = (byte)MathF.Round(255 * MathF.Sqrt(Math.Clamp(intensity, 0, 1)));
                    color = new PclColor(grey, grey, grey);
                    colored.Add(geometry);
                }
                bytes.Add(color.R);
                bytes.Add(color.G);
                bytes.Add(color.B);
            } : null,
        });
        var viewer = new ViewerDocument(result.Document);
        foreach (int geometry in colored) viewer.PointColors.Add(geometry, [.. colors[geometry]]);
        return (viewer, viewer.PointColors.Count > 0
            ? [.. result.Diagnostics.Where(diagnostic => diagnostic.Code != "colours-dropped")]
            : result.Diagnostics);
    }

    [JSImport("reportScene", "scene")]
    private static partial void ReportScene(int elements, int instances, int geometries, int warnings, int errors, bool missingFiles);

    [JSImport("canonicalInputFile", "scene")]
    private static partial string? CanonicalInputFile(string path, bool allowSynthetic);
}
