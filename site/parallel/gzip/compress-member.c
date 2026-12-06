#include <string.h>
#include <zlib.h>

enum { capacity = 132 * 1024 };
static unsigned char source[capacity];
static unsigned char output[capacity];
static const unsigned char rvt_header[] = { 0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0x0b };

unsigned char *source_buffer(void) { return source; }
unsigned char *output_buffer(void) { return output; }
unsigned buffer_capacity(void) { return capacity; }

int encode_member(unsigned input_length)
{
    if (input_length > capacity)
        return -1;
    if (!input_length) {
        static const unsigned char empty_deflate[] = { 3, 0 };
        memcpy(output, rvt_header, sizeof(rvt_header));
        memcpy(output + sizeof(rvt_header), empty_deflate, sizeof(empty_deflate));
        memset(output + sizeof(rvt_header) + sizeof(empty_deflate), 0, 8);
        return sizeof(rvt_header) + sizeof(empty_deflate) + 8;
    }

    z_stream stream = {0};
    stream.next_in = source;
    stream.avail_in = input_length;
    if (deflateInit2(&stream, Z_DEFAULT_COMPRESSION, Z_DEFLATED, MAX_WBITS + 16, 8, Z_DEFAULT_STRATEGY) != Z_OK)
        return -2;

    int status = Z_OK;
    do {
        unsigned remaining = capacity - stream.total_out;
        if (!remaining) break;
        stream.next_out = output + stream.total_out;
        stream.avail_out = remaining < 8192 ? remaining : 8192;
        // Match the write and finish boundaries of GZipStream in this browser build.
        status = deflate(&stream, stream.avail_in ? Z_NO_FLUSH : Z_FINISH);
    } while (status == Z_OK);
    unsigned length = stream.total_out;
    int exact = status == Z_STREAM_END && stream.avail_in == 0;
    deflateEnd(&stream);
    if (!exact)
        return -3;
    memcpy(output, rvt_header, sizeof(rvt_header));
    return (int)length;
}
