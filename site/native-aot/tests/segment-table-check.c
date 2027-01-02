// Deterministic checks of native-aot/segment-table.c, built for wasm32 against stubs of the collector symbols.
// Each exported check returns 1 when it passes. The runner is build-tests/segment-table.test.mjs.
#include "../segment-table.c"

#include <stdint.h>

// Collector state the wrapper reads, at the addresses the wrapper names.
void* segment_table __asm__("_ZN3WKS17seg_mapping_tableE");
size_t step_shift __asm__("_ZN3WKS7gc_heap20min_segment_size_shrE") = 28;
size_t small_object_segment __asm__("_ZN3WKS7gc_heap16soh_segment_sizeE") = 0x20000000;
uint8_t collector_data[512] __asm__("_ZN3WKS7gc_heap18dynamic_data_tableE") __attribute__((aligned(8)));
uint8_t *g_gc_lowest_address, *g_gc_highest_address;

static size_t fake_heap_size;
size_t emscripten_get_heap_size(void)
{
    return fake_heap_size;
}

// The reservation the wrapper forwards to. It hands back stub_result and records what was asked for.
static void *stub_result;
static size_t stub_size;
static size_t stub_alignment;
void* __real__ZN15GCToOSInterface14VirtualReserveEmmjt(size_t size, size_t alignment, uint32_t flags, uint16_t node)
{
    (void)flags;
    (void)node;
    stub_size = size;
    stub_alignment = alignment;
    return stub_result;
}

// No C library in a freestanding build. Written so the compiler does not turn the loop back into a call to memcpy.
__attribute__((optnone)) void *memcpy(void *destination, const void *source, size_t count)
{
    uint8_t *to = destination;
    const uint8_t *from = source;
    for (size_t i = 0; i < count; i++) to[i] = from[i];
    return destination;
}

#define HEAP_BELOW_CUTOFF ((size_t)0x40000000)
#define HEAP_PAST_CUTOFF ((size_t)0xF8000000)
#define SEGMENT ((size_t)256)

static uint32_t old_limits[2];
static uint8_t old_table[TABLE];
static uint8_t arena[SEGMENT + TABLE];
static uint8_t second_arena[SEGMENT + TABLE];

static void reset(size_t heap, uintptr_t lowest, uintptr_t highest)
{
    fake_heap_size = heap;
    g_gc_lowest_address = (uint8_t*)lowest;
    g_gc_highest_address = (uint8_t*)highest;
    old_limits[0] = 0;
    old_limits[1] = INT32_MAX;
    *(uint32_t**)(collector_data + 2 * 104 + 96) = old_limits;
    segment_table = old_table;
    stub_result = arena;
    stub_size = 0;
    stub_alignment = 0;
    for (size_t i = 0; i < TABLE; i++) old_table[i] = (uint8_t)(i * 7 + 3);
    for (size_t i = 0; i < sizeof arena; i++) arena[i] = 0xAA;
    for (size_t i = 0; i < sizeof second_arena; i++) second_arena[i] = 0xBB;
}

static int same(const void *a, const void *b, size_t n)
{
    const uint8_t *x = a, *y = b;
    for (size_t i = 0; i < n; i++) if (x[i] != y[i]) return 0;
    return 1;
}

static int all_bytes(const void *a, uint8_t value, size_t n)
{
    const uint8_t *x = a;
    for (size_t i = 0; i < n; i++) if (x[i] != value) return 0;
    return 1;
}

// A heap at or below the cutoff takes the reservation as it is: no table room, no copy.
int check_below_cutoff_passes_through(void)
{
    reset(HEAP_BELOW_CUTOFF, 0x1000, 0x30000000);
    void *memory = __wrap__ZN15GCToOSInterface14VirtualReserveEmmjt(SEGMENT, 0, 0, 0);
    return memory == arena && stub_size == SEGMENT && all_bytes(arena + SEGMENT, 0xAA, TABLE);
}

// Past the cutoff with the table sized to zero, the reservation gets room for a whole table and the old entries are copied.
int check_copy_on_growth_past_cutoff(void)
{
    reset(HEAP_PAST_CUTOFF, 0x1000, HEAP_PAST_CUTOFF);
    void *memory = __wrap__ZN15GCToOSInterface14VirtualReserveEmmjt(SEGMENT, 0, 0, 0);
    return memory == arena && stub_size == SEGMENT + TABLE && same(arena + SEGMENT, old_table, TABLE);
}

// The entries must survive a second growth too. The collector's table is then the first copy, so the second copy reads from it.
int check_entries_survive_second_growth(void)
{
    reset(HEAP_PAST_CUTOFF, 0x1000, HEAP_PAST_CUTOFF);
    if (__wrap__ZN15GCToOSInterface14VirtualReserveEmmjt(SEGMENT, 0, 0, 0) != arena) return 0;
    segment_table = arena + SEGMENT;
    stub_result = second_arena;
    void *memory = __wrap__ZN15GCToOSInterface14VirtualReserveEmmjt(SEGMENT, 0, 0, 0);
    return memory == second_arena && stub_size == SEGMENT + TABLE
        && same(second_arena + SEGMENT, old_table, TABLE);
}

// A table is copied only when the collector's own table was sized to zero: here the lowest address is past the step.
int check_no_copy_when_table_not_sized_to_zero(void)
{
    reset(HEAP_PAST_CUTOFF, 0x20000000, HEAP_PAST_CUTOFF);
    void *memory = __wrap__ZN15GCToOSInterface14VirtualReserveEmmjt(SEGMENT, 0, 0, 0);
    return memory == arena && stub_size == SEGMENT + TABLE && all_bytes(arena + SEGMENT, 0xAA, TABLE);
}

// After a refusal of a whole small object segment the wrapper asks for half of it next time.
int check_refused_segment_halves(void)
{
    reset(HEAP_BELOW_CUTOFF, 0x1000, 0x30000000);
    size_t segment = 0x20000000;
    stub_result = NULL;
    void *memory = __wrap__ZN15GCToOSInterface14VirtualReserveEmmjt(segment, 0x10000, 0, 0);
    return memory == NULL && small_object_segment == segment / 2 && stub_size == segment;
}

// A reservation that succeeds leaves the small object segment as it is.
int check_granted_segment_unchanged(void)
{
    reset(HEAP_BELOW_CUTOFF, 0x1000, 0x30000000);
    size_t segment = 0x20000000;
    small_object_segment = segment;
    void *memory = __wrap__ZN15GCToOSInterface14VirtualReserveEmmjt(segment, 0x10000, 0, 0);
    return memory == arena && small_object_segment == segment;
}
