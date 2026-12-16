using System.Diagnostics.CodeAnalysis;
using System.Reflection;
using System.Runtime.InteropServices.JavaScript;
using RvtIO;
using RvtIO.Scene;

Console.WriteLine("AotProfile ready");

public static partial class Entry
{
    [JSExport]
    public static string Read(byte[] data, string name)
    {
        using var stream = new MemoryStream(data, writable: false);
        var result = RvtSceneReader.ReadStream(stream, new RvtSceneOptions { ModelKey = name });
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
            var fromSource = cli.GetMethod("RunIfcFromSource", BindingFlags.Static | BindingFlags.NonPublic);
            string[] args = [input, output];
            code = fromSource != null
                ? (int)fromSource.Invoke(null, [args, new NoProgress()])!
                : (int)cli.Assembly.EntryPoint!.Invoke(null, [args])!;
        }
        finally { Console.SetError(original); }
        long size = File.Exists(output) ? new FileInfo(output).Length : 0;
        File.Delete(input);
        File.Delete(output);
        if (code != 0) throw new InvalidOperationException($"{name}: IFC export failed ({code}): {errors}");
        return $"{name}: IFC {size} bytes";
    }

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
