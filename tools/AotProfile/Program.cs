using System.Diagnostics.CodeAnalysis;
using System.Runtime.InteropServices.JavaScript;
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
