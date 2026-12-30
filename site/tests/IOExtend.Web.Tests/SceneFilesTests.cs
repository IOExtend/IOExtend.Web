using IOScene;
using IOViewer.Model;
using Xunit;

/// <summary>The files an export writes from a family whose saved type shows no geometry.</summary>
public sealed class SceneFilesTests : IDisposable
{
    // The program of the page computes the second type: one triangle of the form that the saved type hides.
    private const string Script = """
        globalThis.familyTypeProgram = () => ({ compute: () => ({ elements: [{ id: 1, meshes: [{ material: 0,
          positions: Float64Array.of(0, 0, 0, 1, 0, 0, 0, 0, 1), normals: Float32Array.of(0, -1, 0, 0, -1, 0, 0, -1, 0),
          indices: Uint32Array.of(0, 1, 2) }] }] }) });
        """;

    private readonly string folder = Directory.CreateTempSubdirectory("scene-files-").FullName;

    public void Dispose() => Directory.Delete(folder, recursive: true);

    private static ViewerDocument HiddenFamily(bool program)
    {
        var scene = new SceneDocument { Title = "Family" };
        scene.Models.Add(new SceneModel { Id = 1, Key = "model", Name = "Family" });
        scene.Elements.Add(new SceneElement { Id = 1, ModelId = 1, Name = "Form" });
        return new ViewerDocument(scene)
        {
            FamilyTypes = new ViewerFamilyTypes
            {
                SavedIndex = 0,
                Types =
                [
                    new ViewerFamilyType { Name = "Hidden" },
                    new ViewerFamilyType { Name = "Shown", Instances = program ? null : [] },
                ],
                Program = program ? new ViewerFamilyProgram(Script, "{}", []) : null,
            },
        };
    }

    private string Output(string extension) => Path.Combine(folder, "family" + extension);

    [Fact]
    public void HtmlOfAFamilyWithAProgramNeedsNoSavedGeometry()
    {
        SceneFiles.Write(HiddenFamily(program: true), Output(".html"));

        string html = File.ReadAllText(Output(".html"));
        Assert.Contains("<script id=\"ioviewer-family-program\"", html);
        // family-export-smoke.cjs opens this page in a browser.
        if (Environment.GetEnvironmentVariable("IOEXTEND_FAMILY_HTML") is { Length: > 0 } copy)
            File.WriteAllText(copy, html);
    }

    [Fact]
    public void ABatchRefusesOnlyTheFormatsThatNeedGeometry()
    {
        string[] outputs = [Output(".glb"), Output(".html"), Output(".obj")];

        var errors = SceneFiles.WriteEach(HiddenFamily(program: true), outputs);

        const string noGeometry = "The model has no geometry to export.";
        Assert.Equal(new string?[] { noGeometry, null, noGeometry }, errors);
        Assert.Equal([Output(".html")], Directory.GetFiles(folder));
    }

    [Fact]
    public void HtmlOfAHiddenFamilyWithoutAProgramIsRefused() =>
        Assert.Throws<InvalidDataException>(() => SceneFiles.Write(HiddenFamily(program: false), Output(".html")));
}
