using System.Diagnostics.CodeAnalysis;
using System.Reflection;
using System.Runtime.InteropServices.JavaScript;
using RvtIO;
using RvtIO.Scene;

Console.WriteLine("AotProfile ready");

public static partial class Entry
{
    // The viewer reads with partition and triangle scratch (site/Program.cs, ReadRvt), so the
    // profile has to come from the same scratch path of the kernel. The scratch files live in MEMFS here.
    [JSExport]
    public static string Read(byte[] data, string name)
    {
        using var stream = new MemoryStream(data, writable: false);
        using var triangles = OpenScratch("/tmp/aot-profile.triangles");
        var options = new RvtSceneOptions
        {
            ModelKey = name,
            ReadSourceSceneGeometry = true,
            IncludeReinforcementMeshes = true,
            CreatePartitionScratch = () => OpenScratch("/tmp/aot-profile.partitions"),
        };
        var result = RvtSceneReader.ReadStream(stream, options, triangles);
        var doc = result.Document;
        return $"{name}: {doc.Elements.Count} elements, {doc.Instances.Count} instances, {doc.Geometries.Count} geometries";
    }

    // The IFC export of the operations worker (site/operations), through the same CLI entry.
    [JSExport]
    public static string ExportIfc(byte[] data, string name)
    {
        const string input = "/tmp/aot-profile.rvt", output = "/tmp/aot-profile.ifc";
        File.WriteAllBytes(input, data);
        var cli = Assembly.Load("RvtIO.Cli").EntryPoint!.DeclaringType!;
        var errors = new StringWriter();
        var original = Console.Error;
        Console.SetError(errors);
        int code;
        try
        {
            // The operations worker exports through RunIfcWithScratch (site/operations/Runner.cs).
            var withScratch = cli.GetMethod("RunIfcWithScratch", BindingFlags.Static | BindingFlags.NonPublic)
                ?? throw new InvalidOperationException("RvtIO.Cli has no RunIfcWithScratch.");
            string[] args = [input, output];
            using var archive = OpenScratch("/tmp/aot-profile.export");
            Func<Stream> partitions = () => OpenScratch("/tmp/aot-profile.partitions");
            code = (int)withScratch.Invoke(null, [args, partitions, archive, new NoProgress()])!;
        }
        finally { Console.SetError(original); }
        long size = File.Exists(output) ? new FileInfo(output).Length : 0;
        File.Delete(input);
        File.Delete(output);
        if (code != 0) throw new InvalidOperationException($"{name}: IFC export failed ({code}): {errors}");
        return $"{name}: IFC {size} bytes";
    }

    private static FileStream OpenScratch(string path) =>
        new(path, FileMode.Create, FileAccess.ReadWrite, FileShare.None, 64 * 1024, FileOptions.DeleteOnClose);

    private sealed class NoProgress : IProgress<RvtReadProgress>
    {
        public void Report(RvtReadProgress value) { }
    }

    // The profiler writes its data when this method is called (aotProfilerOptions.writeAt).
    // It calls SendAotProfile by name, so keep that method when the build is trimmed.
    [JSExport]
    [DynamicDependency(nameof(SendAotProfile))]
    public static void WriteAotProfile() { }

    // The profiler passes its data here (aotProfilerOptions.sendTo); record.mjs reads it from stdout.
    public static unsafe void SendAotProfile(ref byte data, int length, string extra)
    {
        fixed (byte* p = &data)
            Console.WriteLine("AOTPROFILE:" + Convert.ToBase64String(new ReadOnlySpan<byte>(p, length)));
    }
}
