// The runtime allocates while it throws an exception. With the heap full that allocation fails too and throws again, with a full
// collection each time, so the read hangs until the stack overflows. Every allocation the collector refuses comes
// through this function first: the page hears of the first one and stops the worker.
#include <emscripten.h>
#include <stdbool.h>

EM_JS(void, report_out_of_memory, (void), { globalThis.IOEXTEND_OUT_OF_MEMORY?.(); });

void __real_RhExceptionHandling_FailedAllocation(void* shadowStack, void* type, bool overflow);

void __wrap_RhExceptionHandling_FailedAllocation(void* shadowStack, void* type, bool overflow)
{
    // An overflow is an array length no heap could hold, not a lack of memory.
    if (!overflow) report_out_of_memory();
    __real_RhExceptionHandling_FailedAllocation(shadowStack, type, overflow);
}
