// Test stub for the Emscripten heap query. The harness defines the function; the heap size is set by each check.
#ifndef IOEXTEND_TEST_EMSCRIPTEN_HEAP_H
#define IOEXTEND_TEST_EMSCRIPTEN_HEAP_H

#include <stddef.h>

size_t emscripten_get_heap_size(void);

#endif
