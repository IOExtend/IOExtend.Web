import * as meshStorage from './paged-storage.js';

// A cluster source the reader still had in memory, read like the file it did not have to write.
function handleOf({ blocks, blockBytes, size }) {
  return {
    async getFile() { return new File([new Blob(blocks).slice(0, size)], 'partitions'); },
    async createSyncAccessHandle() {
      return {
        getSize: () => size,
        // Stops at the end of a block, like a file that returns less than it was asked for. The page builder reads on.
        read(target, { at }) {
          const inside = at % blockBytes, count = Math.min(target.byteLength, blockBytes - inside, Math.max(0, size - at));
          if (count) target.set(new Uint8Array(blocks[Math.floor(at / blockBytes)], inside, count));
          return count;
        },
        close() {},
      };
    },
  };
}

self.onmessage = async ({ data: { scratchDirectory, triangles, cluster, inlineViewer } }) => {
  try {
    let html;
    if (inlineViewer) {
      // The sandboxed frame has an opaque origin and cannot use the isolation service worker.
      const viewer = await fetch(new URL('./paged-viewer.html', import.meta.url));
      if (!viewer.ok) throw new Error('view.pageFailed');
      html = await viewer.blob();
    }
    const source = cluster ? handleOf(cluster) : await scratchDirectory.getFileHandle('partitions');
    const pages = await scratchDirectory.getDirectoryHandle('pages', { create: true });
    let lastUpdate = -Infinity;
    function progress({ phase, completed, total, level }) {
      const now = performance.now();
      if (completed > 0 && completed < total && now - lastUpdate < 500) return;
      lastUpdate = now;
      let percent = 98;
      let key;
      switch (phase) {
        case 'triangles':
          if (completed < total) percent = 97;
          key = 'view.pageTriangles';
          break;
        case 'overview':
          key = 'view.pageOverview';
          break;
        case 'properties':
          key = 'view.pageProperties';
          break;
        default:
          return;
      }
      self.postMessage({ progress: { percent, key, completed, total, level } });
    }
    const manifest = typeof meshStorage.buildLocalMeshPackageFromHandle === 'function'
      ? await meshStorage.buildLocalMeshPackageFromHandle(
        source, pages, true, progress, new URL('./mesh-overview-worker.js', import.meta.url))
      : await meshStorage.buildLocalMeshPackage(await source.getFile(), pages, true, progress);
    if (manifest.triangles !== triangles)
      throw new Error('view.badTriangles');
    await scratchDirectory.removeEntry('partitions');
    const files = Object.create(null);
    for await (const [name, handle] of pages.entries())
      files[name] = await handle.getFile();
    self.postMessage({ files, pages: manifest.pages.length, triangles, html });
  } catch (error) {
    const detail = error.name === 'QuotaExceededError' || /no space available/i.test(error.message)
      ? 'view.pageStorage' : error.message;
    self.postMessage(detail === 'view.pageStorage' || detail === 'view.badTriangles' || detail === 'view.pageFailed'
      ? { localized: { key: detail } } : { error: detail });
  }
};
