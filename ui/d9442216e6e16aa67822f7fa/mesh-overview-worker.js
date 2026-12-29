import { buildWorkerPage, overviewReady } from './paged-storage.js';

self.onmessage = async ({ data }) => {
  try {
    await overviewReady;
    const page = buildWorkerPage(data);
    self.postMessage({ page }, [page.packed.buffer]);
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};
