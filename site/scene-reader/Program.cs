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

    private static void Main() { }

    [JSExport]
    internal static void Open(string path, string output)
    {
        var options = new HtmlViewerOptions { Title = Path.GetFileNameWithoutExtension(path) };
        var (viewer, diagnostics) = Read(path, options);
        if (string.IsNullOrEmpty(viewer.Scene.Title)) viewer.Scene.Title = options.Title;

        ReportScene(viewer.Scene.Elements.Count, viewer.Scene.Instances.Count, viewer.Scene.Geometries.Count,
            diagnostics.Count(d => d.Severity == SceneSeverity.Warning),
            diagnostics.Count(d => d.Severity == SceneSeverity.Error),
            diagnostics.Any(d => d.Code is "missing-xref" or "NwfUnresolvedXref" or "missing-catalog"));
        if (viewer.Scene.Instances.Count == 0 && viewer.Annotations.Count == 0) throw new InvalidDataException("view.noGeometry");

        using var html = File.Create(output);
        using var geometry = new FileStream(output + ".geometry", FileMode.Create, FileAccess.ReadWrite);
        options.BinaryScratch = geometry;
        HtmlViewerExporter.Export(viewer, html, options);
    }

    private static (ViewerDocument, IReadOnlyList<SceneDiagnostic>) Read(string path, HtmlViewerOptions options) =>
        Path.GetExtension(path).ToLowerInvariant() switch
        {
            ".nwd" => ReadNwd(path),
            ".nwf" => ReadNwf(path),
            ".ifc" or ".ifczip" => ReadIfc(path),
            ".dwg" => ReadDwg(path, options),
            ".db1" => ReadTekla(path),
            ".pln" or ".pla" => ReadArchicad(path),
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

    private static (ViewerDocument, IReadOnlyList<SceneDiagnostic>) ReadNwf(string path)
    {
        var assembly = NwcAssembly.OpenNwf(path, new NwcReaderOptions { KeepStreamCatalog = false });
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
}
