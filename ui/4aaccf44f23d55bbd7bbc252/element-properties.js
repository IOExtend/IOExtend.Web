// Property records of ClusterSourceWriter.WriteProperties: the element ID (int64), the length of the JSON (int32), the JSON.
const PREFIX = 12;

export function indexProperties(file, size) {
  const index = new Map();
  const prefix = new DataView(new ArrayBuffer(PREFIX));
  for (let at = 0; at < size;) {
    if (file.read(new Uint8Array(prefix.buffer), { at }) !== PREFIX) throw new Error('view.scratchFailed');
    const length = prefix.getUint32(8, true);
    const start = at + PREFIX;
    at = start + length;
    if (!length || at > size) throw new Error('view.scratchFailed');
    index.set(prefix.getBigInt64(0, true).toString(), [start, length]);
  }
  return index;
}

export async function readProperties({ file, index }, id, signal) {
  const record = index.get(id);
  if (!record) return {};
  const [start, length] = record;
  const element = JSON.parse(await file.slice(start, start + length).text());
  signal?.throwIfAborted();
  if (element?.id !== id) throw new Error('Mismatched element ID in properties.');
  return element.properties;
}
