using System.Runtime.InteropServices.JavaScript;
using System.Runtime.Versioning;
using DwgIO.Scene;
using IfcIO;
using IfcIO.Scene;
using IOScene;
using IOViewer.Exporters;
using IOViewer.Importers;
using IOViewer.Model;
using NwcIO;
using NwcIO.Model;
using NwcIO.Scene;
using PclIO;
using PclIO.Formats.Ept;
using PclIO.Formats.Leica;
using PclIO.Formats.Potree;
using PclIO.Formats.Tiles3d;
using PclIO.Scene;
using PlaIO.Scene;
using TdbIO;
using TdbIO.Scene;

/// <summary>Reads the formats of every IOExtend engine except Revit into one scene and writes its viewer page.</summary>
[SupportedOSPlatform("browser")]
internal static partial class Program
{
    private const int MaxPoints = 1_000_000;

    // Match NwcIO's native source extensions. Other selected files are skipped, not missing a cache.
    private static readonly HashSet<string> NativeNavisworksExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".rvt", ".rfa", ".rte", ".dwg", ".dxf", ".dwf", ".dwfx", ".dgn", ".prp", ".prw", ".ifc", ".skp", ".3ds", ".prj",
        ".fbx", ".rvm", ".stp", ".step", ".igs", ".iges", ".ipt", ".iam", ".ipj", ".jt", ".sat", ".sab", ".prt", ".asm",
        ".sldprt", ".sldasm", ".catpart", ".catproduct", ".cgr", ".model", ".session", ".exp", ".3dm", ".stl", ".wrl",
        ".wrz", ".x_t", ".x_b", ".xpr", ".xas", ".neu", ".g", ".dri", ".man", ".zfc", ".zfs", ".vue", ".obj",
    };

    private static void Main() { }

    [JSExport]
    internal static void Open(string path, string output, string[] selectedPaths)
    {
        var options = new HtmlViewerOptions { Title = Path.GetFileNameWithoutExtension(path) };
        var (viewer, diagnostics) = Read(path, options, selectedPaths);
        if (string.IsNullOrEmpty(viewer.Scene.Title)) viewer.Scene.Title = options.Title;

        bool nwl = Path.GetExtension(path).Equals(".nwl", StringComparison.OrdinalIgnoreCase);
        ReportScene(viewer.Scene.Elements.Count, viewer.Scene.Instances.Count, viewer.Scene.Geometries.Count,
            diagnostics.Count(d => d.Severity == SceneSeverity.Warning),
            diagnostics.Count(d => d.Severity == SceneSeverity.Error),
            // NWL resolves every path before calling NwcIO. Its unresolved warning can also mean a present cache was unreadable.
            diagnostics.Any(d => d.Code is "missing-xref" or "missing-catalog"
                || d.Code == (nwl ? "NwfCacheMissing" : "NwfUnresolvedXref")));
        if (viewer.Scene.Instances.Count == 0 && viewer.Annotations.Count == 0) throw new InvalidDataException("view.noGeometry");

        using var html = File.Create(output);
        using var geometry = new FileStream(output + ".geometry", FileMode.Create, FileAccess.ReadWrite);
        options.BinaryScratch = geometry;
        HtmlViewerExporter.Export(viewer, html, options);
    }

    private static (ViewerDocument, IReadOnlyList<SceneDiagnostic>) Read(string path, HtmlViewerOptions options, string[] selectedPaths) =>
        Path.GetExtension(path).ToLowerInvariant() switch
        {
            ".nwd" => ReadNwd(path),
            ".nwf" => ReadAssembly(NwcAssembly.OpenNwf(path, new NwcReaderOptions { KeepStreamCatalog = false })),
            ".nwl" => ReadNwl(path, selectedPaths),
            ".ifc" or ".ifczip" => ReadIfc(path),
            ".dwg" => ReadDwg(path, options),
            ".db1" => ReadTekla(path),
            ".pln" or ".pla" or ".bpn" => ReadArchicad(path),
            ".glb" => (GlbViewerImporter.Load(path), []),
            ".obj" => (ObjViewerImporter.Load(path), []),
            // Open the chosen manifest directly: the generic probe can fail on long JSON in AOT, and
            // opening the containing folder can select a different dataset.
            ".js" when Path.GetFileName(path).Equals("cloud.js", StringComparison.OrdinalIgnoreCase) => ReadPoints(path, PotreeDocument.Open(path)),
            ".json" when Path.GetFileName(path).Equals("metadata.json", StringComparison.OrdinalIgnoreCase) => ReadPoints(path, PotreeDocument.Open(path)),
            ".json" when Path.GetFileName(path).Equals("ept.json", StringComparison.OrdinalIgnoreCase) => ReadPoints(path, EptDocument.Open(path)),
            ".json" when Path.GetFileName(path).Equals("tileset.json", StringComparison.OrdinalIgnoreCase) => ReadPoints(path, Tiles3dDocument.Open(path)),
            ".json" => (JsonViewerImporter.Load(path), []),
            _ => ReadPoints(path, PclFile.Open(path)),
        };

    private static (ViewerDocument, IReadOnlyList<SceneDiagnostic>) ReadNwd(string path)
    {
        var document = NwcDocument.Open(path, new NwcReaderOptions { KeepStreamCatalog = false });
        var result = NwcSceneReader.Read(document, new NwcSceneOptions { ModelKey = Path.GetFileName(path) });
        return (new ViewerDocument(result.Document), [.. document.Diagnostics.Select(ToScene), .. result.Diagnostics]);
    }

    private static (ViewerDocument, IReadOnlyList<SceneDiagnostic>) ReadNwl(string path, string[] selectedPaths)
    {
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
            var assembly = NwcAssembly.OpenNwl(list, new NwcReaderOptions { KeepStreamCatalog = false });
            // A native entry appends '.nwc' inside NwcIO, even if the mounted cache has a differently cased suffix.
            var unique = assembly.Models.DistinctBy(model =>
                model.GetLoadedPath() is { } loaded ? CanonicalInputFile(loaded, allowSynthetic: true) ?? loaded : null, StringComparer.Ordinal).ToArray();
            var sceneAssembly = unique.Length == assembly.Models.Count ? assembly : NwcAssembly.Create(assembly.Name, unique);
            var (viewer, sceneDiagnostics) = ReadAssembly(sceneAssembly);
            diagnostics.AddRange(sceneDiagnostics);
            if (sceneAssembly != assembly) diagnostics.AddRange(assembly.Diagnostics.Select(ToScene));
            return (viewer, diagnostics);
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

    private static (ViewerDocument, IReadOnlyList<SceneDiagnostic>) ReadAssembly(NwcAssembly assembly)
    {
        var result = NwcSceneReader.Read(assembly);
        return (new ViewerDocument(result.Document),
            [.. assembly.Models.SelectMany(model => model.Diagnostics).Concat(assembly.Diagnostics).Select(ToScene), .. result.Diagnostics]);
    }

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

    private static (ViewerDocument, IReadOnlyList<SceneDiagnostic>) ReadDwg(string path, HtmlViewerOptions options)
    {
        var result = DwgSceneReader.Read(path, new DwgSceneOptions
        {
            UseDrawingUnits = true,
            ResolveXrefs = true,
            HideInvisibleEntities = true,
            HideInvisibleLayers = true,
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

    private static (ViewerDocument, IReadOnlyList<SceneDiagnostic>) ReadPoints(string path, PclDocument document)
    {
        using var cloud = document;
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
            PointObserver = (geometry, point) =>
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
            },
        });
        var viewer = new ViewerDocument(result.Document);
        foreach (int geometry in colored) viewer.PointColors.Add(geometry, [.. colors[geometry]]);
        return (viewer, [.. result.Diagnostics.Where(diagnostic => diagnostic.Code != "colours-dropped")]);
    }

    [JSImport("reportScene", "scene")]
    private static partial void ReportScene(int elements, int instances, int geometries, int warnings, int errors, bool missingFiles);

    [JSImport("canonicalInputFile", "scene")]
    private static partial string? CanonicalInputFile(string path, bool allowSynthetic);
}
