using IOViewer.Model;
using RvtIO.Meshes;
using RvtIO.Scene;

/// <summary>How a Revit family (.rfa) is read and handed to the viewer page, as the IOViewer command line does it.</summary>
internal static class RevitFamily
{
    internal static bool Is(string name) => Path.GetExtension(name).Equals(".rfa", StringComparison.OrdinalIgnoreCase);

    /// <summary>One family is small, so its circles are drawn round and its page computes the types when they are chosen.
    /// From the class schema of the file the reader draws some circles coarser and computes fewer types, so that mode stays off.</summary>
    internal static void Configure(RvtSceneOptions options)
    {
        options.FineCircularEdges = options.FamilyTypeProgram = true;
        options.ReadSourceSceneGeometry = false;
    }

    /// <summary>The viewer document of a read Revit file, with the types when it is a family.</summary>
    internal static ViewerDocument Document(RvtSceneResult result)
    {
        var document = new ViewerDocument(result.Document)
        {
            GeometryIncomplete = result.Diagnostics.Any(diagnostic => diagnostic.Code == "family-incomplete"),
        };
        if (result.FamilyTypes is not { } family) return document;
        document.FamilyTypes = new ViewerFamilyTypes
        {
            SavedIndex = family.SavedIndex,
            Types = [.. family.Types.Select(type => new ViewerFamilyType
            {
                Name = type.Name,
                Parameters = [.. type.Parameters.Select(parameter => new ViewerFamilyValue(parameter.Name, parameter.Text))],
                Instances = type.Instances?.ToList(),
                RefusalCode = type.Refusal?.Code,
                RefusalDetail = type.Refusal?.Detail ?? "",
            })],
            Geometries = [.. family.Geometries],
            Materials = [.. family.Materials],
            Program = family.Program is { } program
                ? new ViewerFamilyProgram(RvtFamilyTypeProgram.Script, program.Data!, program.MaterialIds)
                : null,
        };
        return document;
    }
}
