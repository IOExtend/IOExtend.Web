#if MODEL_EXPORT
using IOScene.Formats;
using IOViewer.Exporters;
using IOViewer.Model;

/// <summary>Writes a read scene to the files of an export, each in the format its extension names.</summary>
internal static class SceneFiles
{
    /// <summary>Writes each file on its own: what one format cannot hold does not stop the others. Returns the error of
    /// each, or null.</summary>
    internal static string?[] WriteEach(ViewerDocument document, string[] outputs, Action<int, int>? progress = null)
    {
        var errors = new string?[outputs.Length];
        for (int i = 0; i < outputs.Length; i++)
        {
            progress?.Invoke(i, outputs.Length);
            try { Write(document, outputs[i]); }
            catch (Exception error) { errors[i] = error.GetBaseException().Message; }
        }
        return errors;
    }

    internal static void Write(ViewerDocument document, string output)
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
}
#endif
