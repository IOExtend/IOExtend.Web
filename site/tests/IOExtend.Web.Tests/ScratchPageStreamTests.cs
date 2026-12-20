using Xunit;

public sealed class ScratchPageStreamTests
{
    // Counts the calls that reach the stream under the cache: in the browser each one crosses into JS.
    private sealed class CountingStream : Stream
    {
        private readonly MemoryStream bytes = new();
        internal int Reads, Writes;
        internal readonly List<int> ReadLengths = [];

        public override bool CanRead => true;
        public override bool CanSeek => true;
        public override bool CanWrite => true;
        public override long Length => bytes.Length;
        public override long Position { get => bytes.Position; set => bytes.Position = value; }
        public override long Seek(long offset, SeekOrigin origin) => bytes.Seek(offset, origin);
        public override void Flush() { }
        public override void SetLength(long value) => bytes.SetLength(value);
        public override int Read(byte[] buffer, int offset, int count) => Read(buffer.AsSpan(offset, count));
        public override void Write(byte[] buffer, int offset, int count) => Write(buffer.AsSpan(offset, count));
        internal byte[] ToArray() => bytes.ToArray();

        public override int Read(Span<byte> buffer)
        {
            Reads++;
            ReadLengths.Add(buffer.Length);
            return bytes.Read(buffer);
        }

        public override void Write(ReadOnlySpan<byte> buffer)
        {
            Writes++;
            bytes.Write(buffer);
        }
    }

    [Theory]
    [InlineData(16, 1, 1)]
    [InlineData(16, 4, 2)]
    [InlineData(64, 8, 3)]
    [InlineData(4096, 3, 4)]
    public void ReadsAndWritesAsAStreamWithoutCache(int pageBytes, int pageCount, int seed)
    {
        var random = new Random(seed);
        var inner = new MemoryStream();
        using var cached = new ScratchPageStream(inner, pageBytes, pageCount);
        var expected = new MemoryStream();
        for (int step = 0; step < 20_000; step++)
        {
            long length = expected.Length;
            // small and page-sized or larger requests, appended, inside the stream and past its end (a hole)
            int count = random.Next(4) == 0 ? random.Next(pageBytes, pageBytes * 4) : random.Next(1, pageBytes * 2);
            long offset = random.Next(3) switch
            {
                0 => length,
                1 => (long)(random.NextDouble() * (length + 1)),
                _ => length + random.Next(pageBytes * 3),
            };
            if (random.Next(2) == 0)
            {
                var data = new byte[count];
                random.NextBytes(data);
                cached.Position = offset;
                cached.Write(data);
                expected.Position = offset;
                expected.Write(data);
            }
            else
            {
                var actual = new byte[count];
                var reference = new byte[count];
                cached.Position = offset;
                int read = cached.Read(actual);
                expected.Position = offset;
                int expectedRead = expected.Read(reference);
                Assert.Equal(expectedRead, read);
                Assert.True(actual.AsSpan(0, read).SequenceEqual(reference.AsSpan(0, read)), $"read of {count} at {offset}, step {step}");
                Assert.Equal(offset + read, cached.Position);
            }
            Assert.Equal(expected.Length, cached.Length);
            if (random.Next(500) == 0)
            {
                cached.Flush();
                Assert.Equal(expected.ToArray(), inner.ToArray());
            }
        }
        cached.Flush();
        Assert.Equal(expected.ToArray(), inner.ToArray());
    }

    [Fact]
    public void WritesAPageOutOnceWhenItLeavesTheCache()
    {
        var inner = new CountingStream();
        var cached = new ScratchPageStream(inner, 64, 2);
        // records extended in turn, as the reader does with the reserved slots of its parameter lists
        for (int round = 0; round < 10; round++)
            foreach (long slot in new long[] { 0, 32, 64, 96 })
            {
                cached.Position = slot + round;
                cached.WriteByte((byte)(round + 1));
            }
        Assert.Equal(0, inner.Writes);
        cached.Position = 128;
        cached.WriteByte(1); // the first page leaves the cache
        Assert.Equal(1, inner.Writes);
        cached.Dispose(); // and the others are written out
        Assert.Equal(3, inner.Writes);
        var bytes = inner.ToArray();
        Assert.Equal(129, bytes.Length);
        Assert.Equal(10, bytes[32 + 9]);
        Assert.Equal(0, bytes[32 + 10]);
    }

    [Fact]
    public void ReadsAKeptPageOnce()
    {
        var inner = new CountingStream();
        inner.Write(Enumerable.Range(0, 256).Select(i => (byte)i).ToArray());
        inner.Reads = 0;
        inner.ReadLengths.Clear();
        using var cached = new ScratchPageStream(inner, 64, 2);
        var buffer = new byte[8];
        foreach (long offset in new long[] { 70, 64, 100, 120, 66 })
        {
            cached.Position = offset;
            cached.ReadExactly(buffer);
            Assert.Equal((byte)offset, buffer[0]);
        }
        Assert.Equal(1, inner.Reads);
        Assert.Equal([64], inner.ReadLengths);
    }

    [Fact]
    public void ReadsAPageOrMoreAsAskedAfterWritingOutWhatItCovers()
    {
        var inner = new CountingStream();
        inner.Write(new byte[256]);
        inner.Writes = 0;
        using var cached = new ScratchPageStream(inner, 64, 4);
        cached.Position = 70;
        cached.WriteByte(7);
        cached.Position = 60;
        var buffer = new byte[100];
        cached.ReadExactly(buffer);
        Assert.Equal(7, buffer[10]);
        Assert.Equal(1, inner.Writes);
        // the page read to take the write, then the read as asked
        Assert.Equal([64, 100], inner.ReadLengths);
    }
}
