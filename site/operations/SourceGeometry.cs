#if RVT_PARTITION_SCRATCH
using System.Runtime.InteropServices.JavaScript;
using RvtIO.Parsing;

#if MODEL_EXPORT
internal static partial class Runner
#else
internal static partial class Program
#endif
{
    private static BrowserSourceGeometry.Worker? geometryWorker;

    [JSExport]
    internal static void EnableSourceGeometryQueue(int capacity)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(capacity, 1);
        ArgumentOutOfRangeException.ThrowIfGreaterThan(capacity, 8);
        BrowserSourceGeometry.QueueFactory = (schema, includeDetailLevels) =>
            ConfigureGeometryQueue(TfSchemaReader.WriteJson(schema), includeDetailLevels)
                ? new GeometryQueue(capacity) : null;
    }

    [JSExport]
    internal static void ConfigureSourceGeometryWorker(string schema, bool includeDetailLevels) =>
        geometryWorker = new BrowserSourceGeometry.Worker(TfSchemaReader.ReadJson(schema), includeDetailLevels);

    [JSExport]
    internal static byte[] DecodeSourceGeometryPacket(byte[] input) =>
        (geometryWorker ?? throw new InvalidOperationException("The geometry worker has no schema.")).Decode(input);

    private sealed class GeometryQueue(int capacity) : BrowserSourceGeometry.IQueue
    {
        public int Capacity { get; } = capacity;
        public int Submit(byte[] packet) => SubmitGeometryPacket(packet);
        public byte[] Collect(int ticket) => CollectGeometryPacket(ticket);
        public void Dispose() => StopGeometryQueue();
    }

    [JSImport("geometryConfigure", "operation")]
    private static partial bool ConfigureGeometryQueue(string schema, bool includeDetailLevels);

    [JSImport("geometrySubmit", "operation")]
    private static partial int SubmitGeometryPacket(byte[] packet);

    [JSImport("geometryCollect", "operation")]
    private static partial byte[] CollectGeometryPacket(int ticket);

    [JSImport("geometryStop", "operation")]
    private static partial void StopGeometryQueue();
}
#endif
