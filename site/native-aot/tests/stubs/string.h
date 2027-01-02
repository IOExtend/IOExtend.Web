// Test stub for the freestanding wasm32 build, which has no C library. The harness defines memcpy.
#ifndef IOEXTEND_TEST_STRING_H
#define IOEXTEND_TEST_STRING_H

#include <stddef.h>

void *memcpy(void *destination, const void *source, size_t count);

#endif
