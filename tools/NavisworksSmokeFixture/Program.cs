using NwcIO.Tests;

if (args.Length != 1)
{
    Console.Error.WriteLine("Usage: NavisworksSmokeFixture <mixed.nwc>");
    return 1;
}

var owner = new Tab(null, "Element", "LcRevitData_Element", new Prop("Fire rating", "FireRating", 4, "2h"));
var solid = new Tab(null, "Material", "LcRevitMaterialProperties", new Prop("Finish", "Finish", 4, "painted"));
var (hierarchy, _) = SyntheticTree.Write(1, new TreeNode("Model", "LcRevitLayer", Children: [
    new("Fire wall", "LcRevitComposite", X: 1, Slots: [new HTab(owner)], Children: [
        new("Solid", "LcRevitSolid", Slots: [new HTab(solid)])]),
    new("Line only", "LcRevitInstance", X: 2),
]));
var fragments = SyntheticFragments.Build(
    new Frag(3, default, 3, 2, 4, Rec: 1),
    new Frag(4, new(0, 4, 0), 1, 1, 4, Rec: 2, MaxX: 10, MaxY: 0));
var triangles = FormatVectors.R1;
var line = FormatVectors.R6;

// An unused, incompressible stream takes the file past the 32 MiB paging cutoff without adding geometry.
var padding = new byte[33 * 1024 * 1024];
new Random(21).NextBytes(padding);
var model = SyntheticNwcFile.Build(hierarchy, fragments, [[.. triangles, .. line]], [triangles.Length, line.Length],
    extraStreams: [
        ("LcOpGuidStore", SyntheticNwcFile.GuidStore(new Guid(1, 0, 0, new byte[8]), new Guid(2, 0, 0, new byte[8]))),
        ("LcOpDBCache", SyntheticNwcFile.PartitionHeader("model.rvt", 0, "LcNwcLoaderPlugin:lcldrevit")),
        ("Padding", padding),
    ]);
File.WriteAllBytes(args[0], model);
return 0;