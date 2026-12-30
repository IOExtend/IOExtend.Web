#if RVT_PARTITION_SCRATCH
using System.Runtime.InteropServices.JavaScript;
using RvtIO;
using RvtIO.Parsing;

#if MODEL_EXPORT
internal static partial class Runner
#else
internal static partial class Program
#endif
{
    private const string WallGeometryMode = "";
    private const string ParameterMode = "parameters";
    private static Func<byte[], byte[]>? decodeGeometry;
    private delegate byte[] ChunkScan(ReadOnlySpan<byte> chunk);
    private static ChunkScan? scanChunk;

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
        RvtFileReader.BrowserParameterQueueFactory = () =>
            ConfigureGeometryQueue(ParameterMode, false) ? new GeometryQueue(capacity, keepPool: true) : null;
        RvtFileReader.BrowserWallGeometryQueueFactory = () =>
            ConfigureGeometryQueue(WallGeometryMode, false) ? new GeometryQueue(capacity) : null;
    }

    [JSExport]
    internal static void ConfigureSourceGeometryWorker(string? schema, bool includeDetailLevels)
    {
        scanChunk = null;
        decodeGeometry = schema switch
        {
            null => BrowserPendingGeometry.DecodeWorkerBatch,
            ParameterMode => RvtFileReader.DecodeQueuedBrowserParameters,
            WallGeometryMode => RvtFileReader.DecodeBrowserWallGeometryPacket,
            _ => new BrowserSourceGeometry.Worker(TfSchemaReader.ReadJson(schema), includeDetailLevels).Decode,
        };
    }

    [JSExport]
    internal static byte[] DecodeSourceGeometryPacket(byte[] input) =>
        (decodeGeometry ?? throw new InvalidOperationException("The geometry worker has no schema."))(input);

    [JSExport]
    internal static void EnableSourceNameQueue(int capacity)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(capacity, 1);
        ArgumentOutOfRangeException.ThrowIfGreaterThan(capacity, 8);
        BrowserNameScan.IndexedQueueFactory = (ids, namesAndCaptionsOnly) =>
            ConfigureNameQueue(ids, namesAndCaptionsOnly)
                ? new NameQueue(capacity) : null;
        BrowserRecordScan.QueueFactory = ids => ConfigureRecordQueue(ids) ? new NameQueue(capacity, keepPool: true) : null;
    }

    [JSExport]
    internal static void ConfigureSourceNameWorker(byte[] ids, bool namesAndCaptionsOnly)
    {
        decodeGeometry = null;
        scanChunk = BrowserNameScan.Worker.FromIndex(ids, namesAndCaptionsOnly).Scan;
    }

    [JSExport]
    internal static void ConfigureSourceRecordWorker(byte[] ids)
    {
        decodeGeometry = null;
        scanChunk = new BrowserRecordScan.Worker(ids).Scan;
    }

    [JSExport]
    internal static byte[] ScanSourceNames(byte[] input) =>
        (scanChunk ?? throw new InvalidOperationException("The name worker has no element index."))(input);

    // The pool takes finished replies out of its slots and holds packets that wait for a worker, so a consumer can have
    // this many packets outstanding for each worker.
    private const int QueueDepth = 3;

    private sealed class GeometryQueue(int capacity, bool keepPool = false) : BrowserSourceGeometry.IQueue
    {
        private const int MaxReplyLength = 16 * 1024 * 1024 + 16;
        private byte[] reply = [];

        public int Capacity { get; } = capacity * QueueDepth;
        public int Submit(Span<byte> packet) => SubmitGeometryPacket(packet);
        public byte[] Collect(int ticket) => CollectGeometryPacket(ticket);
        public bool IsPending(int ticket) => GeometryPending(ticket);

        public ReadOnlyMemory<byte> CollectBuffered(int ticket)
        {
            int length = GetGeometryReplyLength(ticket);
            if (length == 0) return default;
            if (reply.Length < length)
                reply = new byte[Math.Max(length, Math.Min(reply.Length * 2, MaxReplyLength))];
            return CopyGeometryReply(ticket, reply.AsSpan(0, length)) ? reply.AsMemory(0, length) : default;
        }

        public void Dispose()
        {
            // Parameter batches finish before the same workers recover geometry.
            if (!keepPool) StopGeometryQueue();
        }
    }

    private sealed class NameQueue(int capacity, bool keepPool = false) : BrowserNameScan.IQueue
    {
        public int Capacity { get; } = capacity * QueueDepth;

        public unsafe int Submit(ReadOnlySpan<byte> chunk)
        {
            fixed (byte* address = chunk)
                return SubmitNameChunk((int)address, chunk.Length);
        }

        public byte[] Collect(int ticket) => CollectNameChunk(ticket);
        public void Dispose()
        {
            // The same workers recover geometry after the records.
            if (!keepPool) StopNameQueue();
        }
    }

    [JSImport("geometryConfigure", "operation")]
    private static partial bool ConfigureGeometryQueue(string? schema, bool includeDetailLevels);

    [JSImport("geometrySubmit", "operation")]
    private static partial int SubmitGeometryPacket([JSMarshalAs<JSType.MemoryView>] Span<byte> packet);

    [JSImport("geometryCollect", "operation")]
    private static partial byte[] CollectGeometryPacket(int ticket);

    [JSImport("geometryPending", "operation")]
    private static partial bool GeometryPending(int ticket);

    [JSImport("geometryReplyLength", "operation")]
    private static partial int GetGeometryReplyLength(int ticket);

    [JSImport("geometryCopyReply", "operation")]
    private static partial bool CopyGeometryReply(int ticket, [JSMarshalAs<JSType.MemoryView>] Span<byte> destination);

    [JSImport("geometryStop", "operation")]
    private static partial void StopGeometryQueue();

    [JSImport("nameConfigure", "operation")]
    private static partial bool ConfigureNameQueue(byte[] ids, bool namesAndCaptionsOnly);

    [JSImport("recordScanConfigure", "operation")]
    private static partial bool ConfigureRecordQueue(byte[] ids);

    [JSImport("nameSubmit", "operation")]
    private static partial int SubmitNameChunk(int address, int length);

    [JSImport("nameCollect", "operation")]
    private static partial byte[] CollectNameChunk(int ticket);

    [JSImport("nameStop", "operation")]
    private static partial void StopNameQueue();
}
#endif
