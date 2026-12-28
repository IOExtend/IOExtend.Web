import { inflatePartitionMember } from './partition-inflate.js';

self.onmessage = async ({ data }) => {
  if (data === 'ready-check') {
    self.postMessage({ ready: typeof DecompressionStream === 'function' });
    return;
  }
  const { source, jobs, output, state } = data;
  try {
    for (let index = Atomics.add(state, 0, 1); index < jobs.length && Atomics.load(state, 2) === 0;
         index = Atomics.add(state, 0, 1)) {
      await inflatePartitionMember(source, jobs[index], output);
    }
  } catch {
    Atomics.store(state, 2, 1);
  } finally {
    Atomics.sub(state, 1, 1);
    Atomics.notify(state, 1, 1);
  }
};
