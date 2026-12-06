#if RVT_PARTITION_SCRATCH
using System.Runtime.InteropServices.JavaScript;
using System.Runtime.InteropServices;
using RvtIO.Parsing;

#if MODEL_EXPORT
internal static partial class Runner
#else
internal static partial class Program
#endif
{
    private static BrowserSourceGeometry.Worker? geometryWorker;
    private static BrowserNameScan.Worker? nameWorker;
    private static bool pendingGeometryWorker;

    [JSExport]
    internal static void EnableSourceGeometryQueue(int capacity)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(capacity, 1);
        ArgumentOutOfRangeException.ThrowIfGreaterThan(capacity, 8);
        BrowserSourceGeometry.QueueFactory = (schema, includeDetailLevels) =>
            ConfigureGeometryQueue(TfSchemaReader.WriteJson(schema), includeDetailLevels)
                ? new GeometryQueue(capacity) : null;
        BrowserPendingGeometry.QueueFactory = () =>
            ConfigureGeometryQueue(null, false) ? new GeometryQueue(capacity) : null;
    }

    [JSExport]
    internal static void ConfigureSourceGeometryWorker(string? schema, bool includeDetailLevels)
    {
        pendingGeometryWorker = schema == null;
        geometryWorker = schema == null ? null : new BrowserSourceGeometry.Worker(TfSchemaReader.ReadJson(schema), includeDetailLevels);
    }

    [JSExport]
    internal static byte[] DecodeSourceGeometryPacket(byte[] input) =>
        pendingGeometryWorker ? BrowserPendingGeometry.DecodeWorkerBatch(input)
            : (geometryWorker ?? throw new InvalidOperationException("The geometry worker has no schema.")).Decode(input);

    [JSExport]
    internal static void EnableSourceNameQueue(int capacity)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(capacity, 1);
        ArgumentOutOfRangeException.ThrowIfGreaterThan(capacity, 8);
        BrowserNameScan.QueueFactory = (ids, namesAndCaptionsOnly) =>
            ConfigureNameQueue(MemoryMarshal.AsBytes(ids.ToArray().AsSpan()).ToArray(), namesAndCaptionsOnly)
                ? new NameQueue(capacity) : null;
    }

    [JSExport]
    internal static void ConfigureSourceNameWorker(byte[] ids, bool namesAndCaptionsOnly)
    {
        if (ids.Length % sizeof(uint) != 0) throw new InvalidDataException("Truncated Revit name scan index.");
        geometryWorker = null;
        pendingGeometryWorker = false;
        nameWorker = new(MemoryMarshal.Cast<byte, uint>(ids.AsSpan()).ToArray().ToHashSet(), namesAndCaptionsOnly);
    }

    [JSExport]
    internal static byte[] ScanSourceNames(byte[] input) =>
        (nameWorker ?? throw new InvalidOperationException("The name worker has no element index.")).Scan(input);

    private sealed class GeometryQueue(int capacity) : BrowserSourceGeometry.IQueue
    {
        public int Capacity { get; } = capacity;
        public int Submit(byte[] packet) => SubmitGeometryPacket(packet);
        public byte[] Collect(int ticket) => CollectGeometryPacket(ticket);
        public void Dispose() => StopGeometryQueue();
    }

    private sealed class NameQueue(int capacity) : BrowserNameScan.IQueue
    {
        public int Capacity { get; } = capacity;

        public unsafe int Submit(ReadOnlySpan<byte> chunk)
        {
            fixed (byte* address = chunk)
                return SubmitNameChunk((int)address, chunk.Length);
        }

        public byte[] Collect(int ticket) => CollectNameChunk(ticket);
        public void Dispose() => StopNameQueue();
    }

    [JSImport("geometryConfigure", "operation")]
    private static partial bool ConfigureGeometryQueue(string? schema, bool includeDetailLevels);

    [JSImport("geometrySubmit", "operation")]
    private static partial int SubmitGeometryPacket(byte[] packet);

    [JSImport("geometryCollect", "operation")]
    private static partial byte[] CollectGeometryPacket(int ticket);

    [JSImport("geometryStop", "operation")]
    private static partial void StopGeometryQueue();

    [JSImport("nameConfigure", "operation")]
    private static partial bool ConfigureNameQueue(byte[] ids, bool namesAndCaptionsOnly);

    [JSImport("nameSubmit", "operation")]
    private static partial int SubmitNameChunk(int address, int length);

    [JSImport("nameCollect", "operation")]
    private static partial byte[] CollectNameChunk(int ticket);

    [JSImport("nameStop", "operation")]
    private static partial void StopNameQueue();
}
#endif
