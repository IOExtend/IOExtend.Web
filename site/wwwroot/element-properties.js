// Property records of ClusterSourceWriter.WriteProperties: the element ID (int64), the length of the JSON (int32), the JSON.
// For streamed Navisworks, owner links follow the property records: element ID, zero length, owner ID (int64).
const PREFIX = 12;

export function indexProperties(file, size) {
  const index = new Map();
  const prefix = new DataView(new ArrayBuffer(PREFIX));
  const bytes = new Uint8Array(prefix.buffer);
  for (let at = 0; at < size;) {
    if (file.read(bytes, { at }) !== PREFIX) throw new Error('view.scratchFailed');
    const id = prefix.getBigInt64(0, true).toString();
    const length = prefix.getUint32(8, true);
    const start = at + PREFIX;
    at = start + (length || 8);
    if (at > size) throw new Error('view.scratchFailed');
    if (length) {
      index.set(id, [start, length]);
    } else {
      const record = index.get(id);
      if (!record || file.read(bytes.subarray(0, 8), { at: start }) !== 8) throw new Error('view.scratchFailed');
      const owner = prefix.getBigInt64(0, true).toString();
      if (!index.has(owner) || id === owner) throw new Error('view.scratchFailed');
      record[2] = owner;
    }
  }
  return index;
}

async function readElement(file, record, id, signal) {
  const [start, length] = record;
  const element = JSON.parse(await file.slice(start, start + length).text());
  signal?.throwIfAborted();
  if (element?.id !== id) throw new Error('Mismatched element ID in properties.');
  return element;
}

export async function readProperties({ file, index }, id, signal) {
  const record = index.get(id);
  if (!record) return {};
  const { properties } = await readElement(file, record, id, signal);
  const ownerId = record[2];
  if (ownerId === undefined) return properties;
  const owner = await readElement(file, index.get(ownerId), ownerId, signal);
  for (const [name, values] of Object.entries(owner.properties)) {
    const title = `${owner.name || `#${ownerId}`} · ${name}`;
    let label = title;
    for (let suffix = 2; Object.hasOwn(properties, label); suffix++) label = `${title} (${suffix})`;
    properties[label] = values;
  }
  return properties;
}
