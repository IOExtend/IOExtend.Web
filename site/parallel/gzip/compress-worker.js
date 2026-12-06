self.onmessage = async ({ data: { module, shared, first, slotCount, stride, capacity } }) => {
  const { exports } = await WebAssembly.instantiate(module, {
    wasi_snapshot_preview1: {
      proc_exit: code => { throw new Error(`zlib WebAssembly exited with ${code}`); },
    },
  });
  exports._initialize?.();
  if (exports.buffer_capacity() !== capacity) throw new Error('Unexpected gzip worker buffer capacity');
  const wasm = new Uint8Array(exports.memory.buffer);
  const inputAddress = exports.source_buffer();
  const outputAddress = exports.output_buffer();
  self.postMessage('ready');

  for (let sequence = 0;; ++sequence) {
    const base = (first + sequence % slotCount) * stride;
    const header = new Int32Array(shared, base, 4);
    const input = new Uint8Array(shared, base + 16, capacity);
    const output = new Uint8Array(shared, base + 16 + capacity, capacity);
    for (let state; (state = Atomics.load(header, 0)) !== 1;) Atomics.wait(header, 0, state);

    const count = header[1];
    let size = 0;
    if (count >= 0 && count <= capacity) {
      wasm.set(input.subarray(0, count), inputAddress);
      size = exports.encode_member(count);
    }
    if (size >= 18 && size <= capacity) {
      output.set(wasm.subarray(outputAddress, outputAddress + size));
      header[3] = size;
      Atomics.store(header, 0, 2);
    } else {
      Atomics.store(header, 0, 3);
    }
    Atomics.notify(header, 0);
  }
};
