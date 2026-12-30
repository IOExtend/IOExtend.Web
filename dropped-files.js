// Lists dropped files with their paths and walks dropped folders.
export async function droppedFiles(dataTransfer) {
  // Entries and files are readable only until the drop handler returns.
  const files = Array.from(dataTransfer.files);
  const entries = Array.from(dataTransfer.items, item => item.kind === 'file' && item.webkitGetAsEntry?.()).filter(Boolean);
  if (!entries.some(entry => entry.isDirectory)) return files.map(file => ({ file, path: file.name }));

  const found = [];
  async function visit(entry) {
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      found.push({ file, path: entry.fullPath.slice(1) });
      return;
    }
    const reader = entry.createReader();
    for (;;) {
      // Chromium returns at most 100 entries at a time and an empty list at the end.
      const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) return;
      for (const child of batch) await visit(child);
    }
  }
  for (const entry of entries) await visit(entry);
  return found;
}

// Separate loose files with the same name without guessing which one a companion file belongs to.
export function distinctDroppedPaths(files) {
  const seen = new Set();
  const duplicates = new Set();
  for (const { path } of files) {
    if (path.includes('/')) continue;
    if (seen.has(path)) duplicates.add(path);
    seen.add(path);
  }
  if (!duplicates.size) return files;

  const roots = new Set(files.map(({ path }) => path.split('/', 1)[0].normalize().toLowerCase()));
  let number = 0;
  return files.map(item => {
    if (!duplicates.has(item.path)) return item;
    let folder;
    do folder = String(++number); while (roots.has(folder));
    return { ...item, path: `${folder}/${item.path}`, loose: true };
  });
}
