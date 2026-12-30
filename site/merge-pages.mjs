// Puts a new release into a checkout of gh-pages. The files of the release that was live until now stay for the tabs
// that still run it. Those of older releases go, or the branch would grow past the size limit of GitHub Pages.
import { cp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const [release, pages] = process.argv.slice(2).map(path => resolve(path));
if (!release || !pages) throw new Error('Usage: node merge-pages.mjs <release> <gh-pages-checkout>');
const manifest = 'release-files.txt';

async function filesOf(root) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries.filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name).slice(root.length + 1).replaceAll('\\', '/'))
    .filter(name => name !== '.git' && !name.startsWith('.git/'));
}

const added = await filesOf(release);
if (!added.includes('index.html')) throw new Error('The release has no index.html.');
const present = await filesOf(pages);
// A branch written before this list existed is kept whole once.
const live = present.includes(manifest)
  ? new Set((await readFile(join(pages, manifest), 'utf8')).split(/\r?\n/)) : new Set(present);
// The custom domain is configured on gh-pages, not shipped in the release.
for (const name of present) if (name !== 'CNAME' && !live.has(name)) await rm(join(pages, name));
await cp(release, pages, { recursive: true });
await writeFile(join(pages, manifest), added.sort().join('\n') + '\n');
