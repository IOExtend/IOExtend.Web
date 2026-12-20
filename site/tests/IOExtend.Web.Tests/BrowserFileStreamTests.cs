using Xunit;

public sealed class BrowserFileStreamTests
{
    private const int Page = 32 * 1024;

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void SeeksAndReadsMatchTheSourceIncludingTheLastPartialPage(bool cacheSectors)
    {
        var random = new Random(204);
        var source = new byte[Page * 70 + 33];
        random.NextBytes(source);
        var calls = new List<(long, int)>();
        using var stream = new BrowserFileStream(source.Length, (offset, target) =>
        {
            calls.Add((offset, target.Length));
            source.AsSpan(checked((int)offset), target.Length).CopyTo(target);
        }, cacheSectors);

        var buffer = new byte[Page + 10];
        for (int i = 0; i < 1000; i++)
        {
            int start = random.Next(source.Length);
            int count = i % 2 == 0 ? random.Next(4097) : random.Next(Page + 1);
            int expected = Math.Min(count, source.Length - start);
            stream.Position = start;
            Assert.Equal(expected, stream.Read(buffer, 3, count));
            Assert.Equal(start + expected, stream.Position);
            Assert.True(buffer.AsSpan(3, expected).SequenceEqual(source.AsSpan(start, expected)));
        }

        stream.Seek(-16, SeekOrigin.End);
        Assert.Equal(16, stream.Read(buffer));
        Assert.True(buffer.AsSpan(0, 16).SequenceEqual(source.AsSpan(source.Length - 16)));
        int before = calls.Count;
        Assert.Equal(0, stream.Read(buffer));
        stream.Seek(1, SeekOrigin.End);
        Assert.Equal(0, stream.Read(buffer));
        stream.Position = 0;
        Assert.Equal(0, stream.Read(Span<byte>.Empty));
        Assert.Equal(before, calls.Count);
    }

    [Theory]
    [InlineData(true, 2)]
    [InlineData(false, 16)]
    public void AlternatingSectorsCanShareCallsAboveTheSignedOffsetBoundary(bool cacheSectors, int expected)
    {
        long start = (long)int.MaxValue + 1;
        var calls = new List<long>();
        using var stream = new BrowserFileStream(start + Page, (offset, target) =>
        {
            calls.Add(offset);
            target.Fill((byte)(offset / Page));
        }, cacheSectors);
        var buffer = new byte[4096];
        for (int i = 0; i < Page; i += buffer.Length)
        {
            foreach (long position in new[] { start - Page, start })
            {
                stream.Seek(position + i, SeekOrigin.Begin);
                Assert.Equal(buffer.Length, stream.Read(buffer));
                Assert.True(buffer.AsSpan().IndexOfAnyExcept((byte)(position / Page)) < 0);
            }
        }
        Assert.Equal(expected, calls.Count);
        Assert.Equal(start - Page, calls[0]);
        Assert.Equal(start, calls[1]);
    }

    [Fact]
    public void FailedReplacementCannotExposeEitherPageAndDoesNotAdvance()
    {
        const int collision = 64 * Page;
        int calls = 0;
        using var stream = new BrowserFileStream(collision + 11, (offset, target) =>
        {
            calls++;
            target.Fill(offset == 0 ? (byte)17 : (byte)43);
            if (offset == collision)
            {
                Assert.Equal(11, target.Length);
                if (calls == 2) throw new IOException("read failed");
            }
        }, cacheSectors: true);
        Assert.Equal(17, stream.ReadByte());
        stream.Position = collision;
        Assert.Throws<IOException>(() => stream.ReadByte());
        Assert.Equal(collision, stream.Position);
        stream.Position = 0;
        Assert.Equal(17, stream.ReadByte());
        stream.Position = collision;
        Assert.Equal(43, stream.ReadByte());
        Assert.Equal(4, calls);
    }

    [Fact]
    public void CrossingAndLargeReadsUseTheExactRequestedRange()
    {
        var calls = new List<(long, int)>();
        using var stream = new BrowserFileStream(3 * Page, (at, span) =>
        {
            calls.Add((at, span.Length));
            span.Clear();
        }, cacheSectors: true);
        stream.Position = Page - 1;
        Assert.Equal(3, stream.Read(new byte[3]));
        Assert.Equal(4097, stream.Read(new byte[4097]));
        Assert.Equal(new (long, int)[] { (Page - 1, 3), (Page + 2, 4097) }, calls);
    }
}
