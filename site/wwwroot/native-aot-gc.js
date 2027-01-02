// Settings of the NativeAOT collector in WebAssembly, in hexadecimal bytes. Its default young generation is smaller than
// a megabyte, and collecting that often takes half of the reading time. The young generation shares one segment with what
// survived it, and a segment without room for it brings on a full collection, which reads the whole model. Segments of
// 512 MB have several times fewer of them than segments of 256 MB. Memory is reserved by whole segments. The high large
// object threshold leaves room for that: smaller arrays are moved together instead of leaving holes.
// Past the high memory threshold the collector turns young collections into full ones. The default is 90 % of the limit, which a
// large model holds for minutes while hardly anything can be freed, so it is raised to 99 %.
export const readerGc = { DOTNET_GCHighMemPercent: '63', DOTNET_GCSegmentSize: '20000000', DOTNET_GCgen0size: '2000000', DOTNET_GCLOHThreshold: '1000000' };
export const strictReaderGc = { DOTNET_GCHighMemPercent: '63', DOTNET_GCSegmentSize: '8000000', DOTNET_GCgen0size: '1800000', DOTNET_GCLOHThreshold: '1000000' };
// Every geometry worker has a heap of its own. Small segments keep eight of them from reserving memory they do not use.
export const workerGc = { DOTNET_GCSegmentSize: '2000000', DOTNET_GCgen0size: '800000' };
