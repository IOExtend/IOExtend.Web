let file, state;
const reader = new FileReaderSync();

self.onmessage = ({ data }) => {
  if (data.file) {
    ({ file, state } = data);
    self.postMessage('ready');
    return;
  }
  let result = 2;
  try {
    const bytes = new Uint8Array(reader.readAsArrayBuffer(file.slice(data.start, data.end)));
    if (bytes.length === data.end - data.start) {
      data.bytes.set(bytes);
      result = 1;
    }
  } catch {
    // The owner reads this window itself and meets the error there.
  }
  Atomics.store(state, data.index, result);
  Atomics.notify(state, data.index);
};
