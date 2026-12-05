import { buildOverviewPage, overviewReady } from './paged-storage.js';

self.onmessage = async ({ data: { mesh, bounds } }) => {
  try {
    await overviewReady;
    const page = buildOverviewPage(mesh, bounds);
    self.postMessage({ page }, [page.packed.buffer]);
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};
