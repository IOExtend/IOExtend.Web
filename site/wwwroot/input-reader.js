const regularCache = 16 * 1024 * 1024;
const regularPage = 64 * 1024;

// Compound streams can alternate between distant sectors. Keep random reads small,
// then double the window on consecutive misses up to the sequential read limit.
export function createInputReader(file, reader, largeWindow, onRead, containerBudget = 0) {
  // The pooled viewer lends its scratch budget for the compound-file walk.
  let cacheBytes = largeWindow && file.size > regularCache ? Math.max(regularCache, containerBudget) : regularCache;
  let pageBytes = cacheBytes > regularCache ? 512 * 1024 : regularPage;
  const limit = largeWindow ? 4 * 1024 * 1024 : regularPage;
  const pages = new Map();
  const recent = new Set();
  let cached = 0;
  let last;
  let next = 0;
  let windowBytes = limit;
  const prefix = [];
  let borrowed;

  function load(start) {
    const size = start === next ? Math.min(limit, windowBytes * 2) : pageBytes;
    let end = Math.min(start + size, file.size);
    // Stop before an existing window. Every page belongs to exactly one buffer.
    for (let at = start + pageBytes; at < end; at += pageBytes) {
      if (pages.has(at)) {
        end = at;
        break;
      }
    }
    while (cached + end - start > cacheBytes) {
      const oldest = recent.values().next().value;
      recent.delete(oldest);
      for (let at = oldest.start; at < oldest.end; at += pageBytes) pages.delete(at);
      cached -= oldest.bytes.length;
    }
    const bytes = new Uint8Array(reader.readAsArrayBuffer(file.slice(start, end)));
    if (bytes.length !== end - start) return null;
    const block = { start, end, bytes };
    for (let at = start; at < end; at += pageBytes) pages.set(at, block);
    cached += bytes.length;
    next = end;
    windowBytes = bytes.length;
    onRead?.(bytes.length);
    return block;
  }

  function read(position, buffer, offset, count) {
    if (!Number.isSafeInteger(position) || position < 0 || !Number.isSafeInteger(count) ||
        count < 0 || count > file.size - position) return false;
    while (count > 0) {
      if (!last || position < last.start || position >= last.end) {
        last = prefix[Math.floor(position / limit)];
        if (!last) {
          const start = position - position % pageBytes;
          last = pages.get(start) ?? load(start);
          if (!last) return false;
          recent.delete(last);
          recent.add(last);
        }
      }
      const inside = position - last.start;
      const take = Math.min(count, last.end - position);
      buffer.set(last.bytes.subarray(inside, inside + take), offset);
      position += take;
      offset += take;
      count -= take;
    }
    return true;
  }

  // Keep complete windows for the second pass over partition streams. Leave
  // the ordinary LRU available for the directory and other distant sectors.
  read.prefetch = async budget => {
    if (!budget || file.size <= cacheBytes || cacheBytes <= regularCache ||
        typeof file.slice(0, 0).arrayBuffer !== 'function') return;
    const end = Math.min(cacheBytes, budget.available) - regularCache;
    if (end < limit) return;
    borrowed = budget;
    read.finishContainer();
    try {
      for (let start = 0; start + limit <= end; start += limit) {
        const bytes = new Uint8Array(await file.slice(start, start + limit).arrayBuffer());
        if (bytes.length !== limit) throw new Error('view.rangeRead');
        prefix.push({ start, end: start + limit, bytes });
        budget.available -= limit;
        onRead?.(limit);
      }
    } catch (error) {
      read.releasePrefix();
      throw error;
    }
  };
  read.releasePrefix = () => {
    if (!borrowed) return;
    last = undefined;
    borrowed.available += prefix.length * limit;
    prefix.length = 0;
    borrowed = undefined;
  };
  read.finishContainer = () => {
    if (cacheBytes === regularCache) return;
    pages.clear();
    recent.clear();
    last = undefined;
    cached = 0;
    next = 0;
    windowBytes = limit;
    cacheBytes = regularCache;
    pageBytes = regularPage;
  };
  return read;
}
