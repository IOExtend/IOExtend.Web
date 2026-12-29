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
using PclIO.Formats.Leica;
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

    private static void Main() { }

    /// <summary>Writes the model in a format that wwwroot/formats.js offers for it and returns what the engine reports.</summary>
    [JSExport]
    internal static string Write(string path, string format, string output)
    {
        var messages = (format, Path.GetExtension(path).ToLowerInvariant()) switch
        {
            ("html" or "glb" or "obj" or "scene", _) => WriteScene(path, format, output),
            ("dxf", _) => WriteDrawing(path, output),
            (_, ".db1") => WriteTekla(path, format, output),
            (_, ".nwf" or ".nwl") => WriteAssembly(path, format, output),
            _ => WritePoints(path, format, output),
        };
        return string.Join('\n', messages.Distinct().Take(30));
    }

    private static IEnumerable<string> WriteScene(string path, string format, string output)
    {
        var options = new HtmlViewerOptions { Title = Path.GetFileNameWithoutExtension(path) };
        var (viewer, diagnostics) = Read(path, options, format == "html");
        if (string.IsNullOrEmpty(viewer.Scene.Title)) viewer.Scene.Title = options.Title;

        ReportScene(viewer.Scene.Elements.Count, viewer.Scene.Instances.Count, viewer.Scene.Geometries.Count,
            diagnostics.Count(d => d.Severity == SceneSeverity.Warning),
            diagnostics.Count(d => d.Severity == SceneSeverity.Error),
            diagnostics.Any(d => d.Code is "missing-xref" or "NwfUnresolvedXref" or "missing-catalog"));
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

    private static IEnumerable<string> WriteAssembly(string path, string format, string output)
    {
        var assembly = OpenAssembly(path);
        using var file = File.Create(output, BufferSize);
        using var text = new StreamWriter(file);
        assembly.SaveIfc(text, new NwcIfcExportOptions
        {
            SchemaVersion = format == "ifc4" ? NwcIfcSchemaVersion.Ifc4 : NwcIfcSchemaVersion.Ifc2x3,
        });
        return Diagnostics(assembly).Select(diagnostic => diagnostic.Message);
    }

    private static IEnumerable<string> WritePoints(string path, string format, string output)
    {
        var options = new PclReadOptions { MaxDegreeOfParallelism = 1 };
        using var cloud = PclFile.Open(PointSource(path), options);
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

    private static (ViewerDocument, IReadOnlyList<SceneDiagnostic>) Read(string path, HtmlViewerOptions options, bool forViewer) =>
        Path.GetExtension(path).ToLowerInvariant() switch
        {
            ".nwd" => ReadNwd(path),
            ".nwf" or ".nwl" => ReadAssembly(OpenAssembly(path)),
            ".ifc" or ".ifczip" => ReadIfc(path),
            ".dwg" => ReadDwg(path, options, forViewer),
            ".db1" => ReadTekla(path),
            ".pln" or ".pla" or ".bpn" => ReadArchicad(path),
            ".glb" => (GlbViewerImporter.Load(path), []),
            ".obj" => (ObjViewerImporter.Load(path), []),
            ".json" when !IsDataset(path) => (JsonViewerImporter.Load(path), []),
            _ => ReadPoints(PointSource(path)),
        };

    private static bool IsDataset(string path) =>
        Path.GetFileName(path).ToLowerInvariant() is "cloud.js" or "metadata.json" or "ept.json" or "tileset.json";

    // The folder tells the engine the format of a dataset. From the manifest it would parse the first 8 KB, and the exception
    // about a longer or a foreign one stops the AOT build of .NET 11 with "memory access out of bounds".
    private static string PointSource(string path) => IsDataset(path) ? Path.GetDirectoryName(path)! : path;

    private static (ViewerDocument, IReadOnlyList<SceneDiagnostic>) ReadNwd(string path)
    {
        var document = NwcDocument.Open(path, new NwcReaderOptions { KeepStreamCatalog = false });
        var result = NwcSceneReader.Read(document, new NwcSceneOptions { ModelKey = Path.GetFileName(path) });
        return (new ViewerDocument(result.Document), [.. document.Diagnostics.Select(ToScene), .. result.Diagnostics]);
    }

    private static NwcAssembly OpenAssembly(string path)
    {
        var options = new NwcReaderOptions { KeepStreamCatalog = false };
        if (Path.GetExtension(path).Equals(".nwf", StringComparison.OrdinalIgnoreCase)) return NwcAssembly.OpenNwf(path, options);
        // A list is read only at the paths it states, and those are often of the computer it was saved on.
        var folder = Path.GetDirectoryName(path)!;
        var models = File.ReadLines(path).Select(line => line.Trim().Replace('\\', '/')).Where(line => line.Length > 0)
            .Select(line => Path.Combine(folder, line))
            .Select(model => File.Exists(model) ? model : Path.Combine(folder, Path.GetFileName(model)));
        var list = Path.Combine(Path.GetTempPath(), Path.GetFileName(path));
        File.WriteAllLines(list, models);
        return NwcAssembly.OpenNwl(list, options);
    }

    private static (ViewerDocument, IReadOnlyList<SceneDiagnostic>) ReadAssembly(NwcAssembly assembly)
    {
        var result = NwcSceneReader.Read(assembly);
        return (new ViewerDocument(result.Document), [.. Diagnostics(assembly), .. result.Diagnostics]);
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

    private static (ViewerDocument, IReadOnlyList<SceneDiagnostic>) ReadPoints(string path)
    {
        using var cloud = PclFile.Open(path);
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
