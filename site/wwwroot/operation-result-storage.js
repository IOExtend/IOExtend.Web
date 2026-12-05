import { scratchUnavailable } from './scratch-directory.js';

export async function createResultStorage(fs, output, directory, slotsNeeded, scratchPaths = []) {
  if (!directory || !globalThis.FileSystemFileHandle?.prototype.createSyncAccessHandle) return;

  const slots = [];
  const mapped = new WeakMap();
  const temporaryPrefix = '/result/.' + output.split('/').at(-1) + '.';
  const { mknod, unlink } = fs;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    fs.mknod = mknod;
    fs.unlink = unlink;
    let firstError;
    for (const { handle } of slots) {
      try { handle.close(); }
      catch (error) { firstError ??= error; }
    }
    if (firstError) throw firstError;
  }

  try {
    for (let index = 0; index < slotsNeeded + scratchPaths.length; index++) {
      const file = await directory.getFileHandle(String(index), { create: true });
      slots.push({ file, handle: await file.createSyncAccessHandle(), used: false });
    }
  } catch (error) {
    close();
    if (scratchUnavailable(error)) return;
    throw error;
  }

  fs.mknod = function (path, mode, ...args) {
    const node = mknod.call(this, path, mode, ...args);
    // Revit names temporary files after the result. NwcIO uses an independent name.
    const isTemporary = path.endsWith('.tmp') &&
      (path.startsWith(temporaryPrefix) || /^\/result\/nwcio-[0-9a-f]{32}\.tmp$/.test(path));
    if (!fs.isFile(mode) || (path !== output && !isTemporary && !scratchPaths.includes(path))) return node;
    const slot = slots.find(item => !item.used);
    if (!slot) return node;
    slot.used = true;
    mapped.set(node, slot);
    const { handle } = slot;
    const { setattr } = node.node_ops;
    node.node_ops = { ...node.node_ops, setattr(target, { size, ...attrs }) {
      if (size !== undefined) {
        handle.truncate(size);
        target.usedBytes = size;
      }
      setattr(target, attrs);
    } };
    node.stream_ops = {
      llseek: node.stream_ops.llseek,
      fsync() { handle.flush(); return 0; },
      read(stream, buffer, offset, length, position) {
        const count = Math.min(length, Math.max(0, node.usedBytes - position));
        return count ? handle.read(buffer.subarray(offset, offset + count), { at: position }) : 0;
      },
      write(stream, buffer, offset, length, position) {
        for (let written = 0; written < length;) {
          const count = handle.write(buffer.subarray(offset + written, offset + length), { at: position + written });
          if (count <= 0) throw new fs.ErrnoError(29);
          written += count;
        }
        node.usedBytes = Math.max(node.usedBytes, position + length);
        return length;
      },
    };
    return node;
  };

  fs.unlink = function (path) {
    const { object: node } = fs.analyzePath(path);
    const slot = node && mapped.get(node);
    unlink.call(this, path);
    if (!slot) return;
    slot.handle.truncate(0);
    slot.used = false;
    mapped.delete(node);
  };

  return {
    close,
    async result(name) {
      const node = fs.lookupPath(output).node;
      const slot = mapped.get(node);
      if (!slot) return;
      close();
      const file = await slot.file.getFile();
      if (file.size !== node.usedBytes) throw new Error('The saved file has an unexpected length.');
      return new File([file], name);
    },
  };
}
