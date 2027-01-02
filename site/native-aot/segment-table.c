// The collector keeps the table of its segments at the end of the reservation of its own tables. It rounds the end of the heap up
// to its smallest segment to size that table, and for a heap that reaches the last such step below 4 GB the sum wraps to zero:
// the table gets no memory of its own and the allocator writes over it, or the next larger table starts out empty. Either way the
// collection after that loses track of live objects. So past that step every such reservation gets room for a whole table here,
// and a table that was sized to zero is copied to the next one, which the collector then takes for empty too.
#include <emscripten/heap.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

// 12 bytes for every step of 4 GB. The segments of native-aot-gc.js need 128 steps or fewer.
#define TABLE 4096

extern uint8_t *g_gc_lowest_address, *g_gc_highest_address;
extern void* segment_table __asm__("_ZN3WKS17seg_mapping_tableE");
extern size_t step_shift __asm__("_ZN3WKS7gc_heap20min_segment_size_shrE");
extern size_t small_object_segment __asm__("_ZN3WKS7gc_heap16soh_segment_sizeE");
extern uint8_t collector_data[] __asm__("_ZN3WKS7gc_heap18dynamic_data_tableE");

// The collector may let the old generation grow to 2 GB. It takes what is left until the next full collection as that limit minus
// the size, without a sign, so past 2 GB the rest reads as negative and nearly every collection walks the whole heap. With a limit
// of 4 GB the rest stays positive, and it stays below 2 GB because the collector lets this generation grow 1.8 times at most.
// The offsets belong to the version of the runtime in IOExtend.Reader.csproj: 104 bytes for each generation, the pointer to its
// limits at 96, the largest size at 4. A field that does not hold the limit of that version is left alone.
static void raise_old_generation_limit(void)
{
    uint32_t* limits = *(uint32_t**)(collector_data + 2 * 104 + 96);
    if (limits && limits[1] == INT32_MAX) limits[1] = UINT32_MAX;
}

void* __real__ZN15GCToOSInterface14VirtualReserveEmmjt(size_t size, size_t alignment, uint32_t flags, uint16_t node);

void* __wrap__ZN15GCToOSInterface14VirtualReserveEmmjt(size_t size, size_t alignment, uint32_t flags, uint16_t node)
{
    // The limits are not set yet when the first segment is reserved. Before the old generation nears 2 GB it takes more segments.
    raise_old_generation_limit();
    // Segments are reserved with an alignment, the collector's own tables without one, after the segment they have to cover.
    uintptr_t step = (uintptr_t)1 << step_shift;
    if (alignment || emscripten_get_heap_size() <= 0 - step)
    {
        void* memory = __real__ZN15GCToOSInterface14VirtualReserveEmmjt(size, alignment, flags, node);
        // The collector scans the stack conservatively, so a word left there can hold a large array and its segment in place, and
        // the memory that is free lies in pieces smaller than a segment for small objects. The collector asks again at its next
        // collections, always for the same size, until it gives up. After a refusal it asks for half, down to its smallest segment.
        // A refused large object of the same size counts too, there is no room for a whole segment then either.
        if (!memory && alignment && size == small_object_segment && size > step) small_object_segment = size / 2;
        return memory;
    }
    uint8_t* tables = __real__ZN15GCToOSInterface14VirtualReserveEmmjt(size + TABLE, alignment, flags, node);
    int sizedToZero = segment_table && (uintptr_t)g_gc_lowest_address < step && (uintptr_t)g_gc_highest_address > 0 - step;
    if (tables && sizedToZero) memcpy(tables + size, segment_table, TABLE);
    return tables;
}
