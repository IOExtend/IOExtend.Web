internal sealed class BrowserFileStream(long length, BrowserFileStream.RangeReader readRange, bool cacheSectors) : Stream
{
    internal delegate void RangeReader(long offset, Span<byte> destination);

    // Compound files alternate between sectors of data and their allocation tables.
    // Keep small aligned reads inside WASM, even when JS already has the file window.
    private const int PageBytes = 32 * 1024;
    private const int PageCount = 64;
    private readonly (long Start, byte[]? Bytes)[]? pages = cacheSectors ? new (long, byte[]?)[PageCount] : null;
    private long position;

    public override bool CanRead => true;
    public override bool CanSeek => true;
    public override bool CanWrite => false;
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

    public override int Read(byte[] buffer, int offset, int count)
    {
        ValidateBufferArguments(buffer, offset, count);
        return Read(buffer.AsSpan(offset, count));
    }

    public override int Read(Span<byte> buffer)
    {
        if (position >= length || buffer.IsEmpty) return 0;
        int count = (int)Math.Min(buffer.Length, length - position);
        int inside = (int)(position % PageBytes);
        if (pages != null && count <= 4096 && inside + count <= PageBytes)
        {
            long start = position - inside;
            ref var page = ref pages[(int)(start / PageBytes % PageCount)];
            if (page.Bytes == null || page.Start != start)
            {
                // A failed read can partially overwrite the previous occupant.
                page.Start = -1;
                page.Bytes ??= GC.AllocateUninitializedArray<byte>(PageBytes);
                readRange(start, page.Bytes.AsSpan(0, (int)Math.Min(PageBytes, length - start)));
                page.Start = start;
            }
            page.Bytes.AsSpan(inside, count).CopyTo(buffer);
        }
        else
        {
            readRange(position, buffer[..count]);
        }
        position += count;
        return count;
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
        Position = checked(start + offset);
        return position;
    }

    public override void Flush() { }
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
}
