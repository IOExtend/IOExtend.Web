/// <summary>A page cache over the reader's scratch storage, which appends and reads back at random and extends
/// reserved slots of many records in turn. Each call to the stream under it crosses into JS. A
/// <see cref="BufferedStream"/> reads a whole buffer for every read it misses and writes out what it holds whenever
/// the reader moves elsewhere; this one keeps pages that were read or written, and writes a page out once, when it
/// leaves the cache.</summary>
internal sealed class ScratchPageStream : Stream
{
    private sealed class Page(byte[] bytes)
    {
        internal long Start;
        internal readonly byte[] Bytes = bytes;
        internal int DirtyStart = int.MaxValue;
        internal int DirtyEnd;
    }

    private readonly Stream inner;
    private readonly int pageBytes;
    private readonly int pageCount;
    private readonly Dictionary<long, LinkedListNode<Page>> pages = [];
    private readonly LinkedList<Page> recent = new();
    private long position;
    private long length;
    private long stored;

    internal ScratchPageStream(Stream inner, int pageBytes, int pageCount)
    {
        ArgumentNullException.ThrowIfNull(inner);
        ArgumentOutOfRangeException.ThrowIfLessThan(pageBytes, 1);
        ArgumentOutOfRangeException.ThrowIfLessThan(pageCount, 1);
        this.inner = inner;
        this.pageBytes = pageBytes;
        this.pageCount = pageCount;
        length = stored = inner.Length;
    }

    public override bool CanRead => true;
    public override bool CanSeek => true;
    public override bool CanWrite => true;
    public override long Length => length;

    public override long Position
    {
        get => position;
        set
        {
            ArgumentOutOfRangeException.ThrowIfNegative(value);
            position = value;
        }
    }

    public override long Seek(long offset, SeekOrigin origin)
    {
        long start = origin switch
        {
            SeekOrigin.Begin => 0,
            SeekOrigin.Current => position,
            SeekOrigin.End => length,
            _ => throw new ArgumentOutOfRangeException(nameof(origin)),
        };
        return Position = checked(start + offset);
    }

    public override int Read(byte[] buffer, int offset, int count)
    {
        ValidateBufferArguments(buffer, offset, count);
        return Read(buffer.AsSpan(offset, count));
    }

    public override int Read(Span<byte> destination)
    {
        int count = (int)Math.Min(destination.Length, Math.Max(0, length - position));
        if (count == 0) return 0;
        destination = destination[..count];
        if (count >= pageBytes)
        {
            // A read of a page or more goes to the stream as asked, after the pages it covers are written out.
            WriteOut(position, count);
            ReadStored(position, destination);
        }
        else
        {
            long at = position;
            for (int copied = 0; copied < count;)
            {
                long start = at / pageBytes * pageBytes;
                int inside = (int)(at - start);
                int part = Math.Min(count - copied, pageBytes - inside);
                GetPage(start).Bytes.AsSpan(inside, part).CopyTo(destination[copied..]);
                copied += part;
                at += part;
            }
        }
        position += count;
        return count;
    }

    public override void Write(byte[] buffer, int offset, int count)
    {
        ValidateBufferArguments(buffer, offset, count);
        Write(buffer.AsSpan(offset, count));
    }

    public override void Write(ReadOnlySpan<byte> source)
    {
        if (source.IsEmpty) return;
        long end = checked(position + source.Length);
        if (source.Length >= pageBytes)
        {
            // The kept pages take the bytes as well, so what they write out later stays the same.
            long first = position / pageBytes * pageBytes;
            for (long start = first; start < end; start += pageBytes)
            {
                if (!pages.TryGetValue(start, out var node)) continue;
                long from = Math.Max(position, start);
                long to = Math.Min(end, start + pageBytes);
                source.Slice((int)(from - position), (int)(to - from)).CopyTo(node.Value.Bytes.AsSpan((int)(from - start)));
            }
            inner.Position = position;
            inner.Write(source);
            stored = Math.Max(stored, end);
        }
        else
        {
            long at = position;
            for (int copied = 0; copied < source.Length;)
            {
                long start = at / pageBytes * pageBytes;
                int inside = (int)(at - start);
                int part = Math.Min(source.Length - copied, pageBytes - inside);
                var page = GetPage(start);
                source.Slice(copied, part).CopyTo(page.Bytes.AsSpan(inside));
                page.DirtyStart = Math.Min(page.DirtyStart, inside);
                page.DirtyEnd = Math.Max(page.DirtyEnd, inside + part);
                copied += part;
                at += part;
            }
        }
        position = end;
        length = Math.Max(length, end);
    }

    public override void Flush()
    {
        foreach (var page in recent) WriteOut(page);
        inner.Flush();
    }

    public override void SetLength(long value) => throw new NotSupportedException();

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            try { Flush(); }
            finally { inner.Dispose(); }
        }
        base.Dispose(disposing);
    }

    private Page GetPage(long start)
    {
        if (pages.TryGetValue(start, out var node))
        {
            if (node != recent.First)
            {
                recent.Remove(node);
                recent.AddFirst(node);
            }
            return node.Value;
        }
        Page page;
        if (pages.Count == pageCount)
        {
            node = recent.Last!;
            recent.RemoveLast();
            page = node.Value;
            WriteOut(page);
            pages.Remove(page.Start);
        }
        else
        {
            page = new Page(new byte[pageBytes]);
            node = new LinkedListNode<Page>(page);
        }
        page.Start = start;
        // Bytes past what the stream holds read as zeros, as in a file.
        int held = (int)Math.Clamp(stored - start, 0, pageBytes);
        if (held > 0) ReadStored(start, page.Bytes.AsSpan(0, held));
        page.Bytes.AsSpan(held).Clear();
        pages.Add(start, node);
        recent.AddFirst(node);
        return page;
    }

    private void WriteOut(long offset, int count)
    {
        long end = offset + count;
        for (long start = offset / pageBytes * pageBytes; start < end; start += pageBytes)
            if (pages.TryGetValue(start, out var node)) WriteOut(node.Value);
    }

    private void WriteOut(Page page)
    {
        if (page.DirtyEnd <= page.DirtyStart) return;
        inner.Position = page.Start + page.DirtyStart;
        inner.Write(page.Bytes.AsSpan(page.DirtyStart, page.DirtyEnd - page.DirtyStart));
        stored = Math.Max(stored, page.Start + page.DirtyEnd);
        page.DirtyStart = int.MaxValue;
        page.DirtyEnd = 0;
    }

    private void ReadStored(long offset, Span<byte> destination)
    {
        // What lies past the stored bytes was never written: zeros, as in a file.
        int held = (int)Math.Clamp(stored - offset, 0, destination.Length);
        if (held > 0)
        {
            inner.Position = offset;
            inner.ReadExactly(destination[..held]);
        }
        destination[held..].Clear();
    }
}
