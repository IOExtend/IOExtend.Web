import { createInputReader } from './input-reader.js';

export const root = '/input';

const fold = name => name.normalize().toLowerCase();

/** Shows the chosen files to the engines as a folder. The bytes stay in the files until an engine reads them. */
export function mountFiles(fs, files, onRead, findAnywhere) {
  const byName = new Map();
  const folders = new Map();
  let mounted = false;

  // Models made on Windows spell the names of their files in any case, and an assembly or a drawing can keep the paths
  // of the computer it was saved on.
  function find({ exact, folded }, name) {
    // While the files are being added, a similar name must not lead to a file that is already there.
    if (mounted) {
      const direct = exact.get(name);
      if (direct) return direct;
      const wanted = fold(name);
      // An ambiguous local name is not a reason to search elsewhere.
      const node = folded.has(wanted) ? folded.get(wanted) : findAnywhere && byName.get(wanted);
      if (node) return node;
    }
    throw new fs.ErrnoError(44);
  }

  function register(path, node) {
    const entries = folders.get(path.slice(0, path.lastIndexOf('/')));
    if (!entries) return;
    entries.exact.set(node.name, node);
    registerFolded(entries.folded, node);
  }

  function registerFolded(index, node) {
    const name = fold(node.name);
    index.set(name, index.has(name) ? undefined : node);
  }

  function addFolder(path) {
    if (folders.has(path)) return;
    const entries = { exact: new Map(), folded: new Map() };
    fs.mkdirTree(path);
    const { node } = fs.lookupPath(path);
    node.node_ops = { ...node.node_ops, lookup: (_, name) => find(entries, name) };
    register(path, node);
    folders.set(path, entries);
  }

  addFolder(root);
  const paths = new Set();
  for (const { file, path } of files) {
    if (paths.has(path)) throw new Error(`More than one file has the path "${path}". Open the files or folders separately.`);
    paths.add(path);
    const target = `${root}/${path}`;
    for (let at = root.length + 1; (at = target.indexOf('/', at)) !== -1; at++) addFolder(target.slice(0, at));
    fs.writeFile(target, new Uint8Array());
    const { node } = fs.lookupPath(target);
    node.usedBytes = file.size;
    node.atime = node.mtime = node.ctime = file.lastModified;
    register(target, node);
    registerFolded(byName, node);
    let read;
    let streams = 0;
    node.stream_ops = { ...node.stream_ops,
      open() { streams++; },
      close() { if (--streams === 0) read = undefined; },
      read(stream, buffer, offset, length, position) {
        const count = Math.min(length, Math.max(0, file.size - position));
        read ??= createInputReader(file, new FileReaderSync(), false, onRead);
        if (count && !read(position, buffer, offset, count)) throw new Error('view.rangeRead');
        return count;
      },
    };
  }
  mounted = true;
}
