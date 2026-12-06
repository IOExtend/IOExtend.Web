#include <string.h>
#include "zlib.h"

static unsigned accepted_count;
static unsigned rejected_count;

unsigned rvtio_exact_zlib_count(int accepted)
{
    return accepted ? accepted_count : rejected_count;
}

int rvtio_inflate_member(const unsigned char *source, unsigned source_length,
                        unsigned char *output, unsigned output_length)
{
    static const unsigned char header[] = { 0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0x0b };
    if (source_length < sizeof(header) + 8 || memcmp(source, header, sizeof(header)) != 0)
        return 0;

    unsigned char empty;
    z_stream stream = {0};
    stream.next_in = (unsigned char *)source;
    stream.avail_in = source_length;
    stream.next_out = output_length ? output : &empty;
    stream.avail_out = output_length ? output_length : 1;

    if (inflateInit2(&stream, 15 + 16) != Z_OK)
        return -1;

    int result = inflate(&stream, Z_FINISH);
    int exact = result == Z_STREAM_END && stream.avail_in == 0 && stream.total_out == output_length;
    inflateEnd(&stream);
    if (exact)
        ++accepted_count;
    else
        ++rejected_count;
    return exact;
}
