import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

globalThis.navigator ??= { language: 'en' };
globalThis.location ??= { search: '' };
const { canView, findModels, needsFolder, usesMainReader } = await import('./wwwroot/formats.js');

const open = (...paths) => findModels(paths.map(path => ({ path, file: { name: path.split('/').pop() } }))).map(({ path }) => path);

test('the start screen lists only formats the viewer opens', async () => {
  const page = await readFile(new URL('./wwwroot/index.html', import.meta.url), 'utf8');
  const listed = [...page.matchAll(/<code>(\.\w+)<\/code>/g)].map(match => match[1]);
  assert(listed.length > 10);
  assert.deepEqual(listed.filter(extension => !canView('model' + extension)), []);
  assert(!canView('notes.txt'));
});

test('Revit models and Navisworks caches keep their own reader', () => {
  assert.deepEqual(['a.RVT', 'a.rfa', 'a.nwc', 'a.nwd', 'a.ifc'].map(usesMainReader), [true, true, true, false, false]);
});

test('files that only point at other files need a folder', () => {
  assert.deepEqual(['a.NWF', 'a.nwl', 'a.rcp', 'Cloud.js', 'tileset.json'].map(needsFolder), [true, true, true, true, true]);
  assert.deepEqual(['a.nwd', 'a.dwg', 'a.db1', 'scene.json'].map(needsFolder), [false, false, false, false]);
});

test('a project is opened instead of the files it joins', () => {
  assert.deepEqual(open('p/all.nwf', 'p/a.nwc', 'p/b.nwc'), ['p/all.nwf']);
  assert.deepEqual(open('p/scan.rcp', 'p/scan Support/1.rcs'), ['p/scan.rcp']);
  assert.deepEqual(open('p/site.smf', 'p/site.smf.data/Versioning/site_1.smf'), ['p/site.smf']);
  assert.deepEqual(open('p/House.rvt', 'p/scans/site.rcp', 'p/scans/1.rcs'), ['p/scans/site.rcp', 'p/House.rvt']);
  assert.deepEqual(open('p/a.nwc', 'p/b.nwc', 'p/readme.txt'), ['p/a.nwc', 'p/b.nwc']);
});

test('a tileset leads to its root and a FARO scan to its folder', () => {
  assert.deepEqual(open('t/sub/tileset.json', 't/tileset.json', 't/a.pnts'), ['t/tileset.json']);
  assert.deepEqual(open('one/tileset.json', 'two/tileset.json'), ['one/tileset.json', 'two/tileset.json']);
  assert.deepEqual(open('p/Scan_001.fls/Main', 'p/Scan_001.fls/Scans/1/Params'), ['p/Scan_001.fls']);
});

test('a tileset does not hide independent models in its folder or a sibling folder', () => {
  assert.deepEqual(open('p/tiles/tileset.json', 'p/tiles/tile.pnts', 'p/tiles/mesh.obj', 'p/other/model.obj', 'p/other/scan.pnts'),
    ['p/tiles/tileset.json', 'p/tiles/mesh.obj', 'p/other/model.obj', 'p/other/scan.pnts']);
});

test('the expanded tileset list includes nested manifests and tile files without expanding other project types', () => {
  const items = ['p/tileset.json', 'p/tile.pnts', 'p/models/mesh.glb', 'p/child/tileset.json',
    'p/all.nwf', 'p/cache.nwc', 'p/Tower.db1', 'p/old/Tower.db1'].map(path => ({ path }));
  assert.deepEqual(findModels(items, { includeTiles: true }).map(({ path }) => path),
    ['p/all.nwf', 'p/tileset.json', 'p/child/tileset.json', 'p/Tower.db1', 'p/tile.pnts', 'p/models/mesh.glb']);
});

test('files of other programs do not hide the model', () => {
  assert.deepEqual(open('m/House.db1', 'm/xslib.db1', 'm/ref/crane.dwg', 'm/old/House.db1'), ['m/House.db1']);
  assert.deepEqual(open('m/house.ifc', 'm/metadata.json', 'm/parts.csv'), ['m/house.ifc']);
  assert.deepEqual(open('c/metadata.json', 'c/octree.bin', 'c/hierarchy.bin'), ['c/metadata.json']);
  assert.deepEqual(open('c/scene.json'), ['c/scene.json']);
  assert.deepEqual(open('a/house.pln', 'a/house.bpn'), ['a/house.pln']);
  assert.deepEqual(open('a/house.bpn'), ['a/house.bpn']);
  assert.deepEqual(open('c/readme.txt'), []);
});

test('an NWL keeps standalone models beside it available in the picker', () => {
  assert.deepEqual(open('p/nav/all.nwl', 'p/nav/a.nwc', 'p/nav/sub/b.NWD', 'p/other/independent.nwd'),
    ['p/nav/all.nwl', 'p/nav/a.nwc', 'p/nav/sub/b.NWD', 'p/other/independent.nwd']);
});

test('ASC is a fallback, including when a joined project is present', () => {
  assert.deepEqual(open('p/scan.asc', 'p/readme.txt'), ['p/scan.asc']);
  assert.deepEqual(open('p/all.nwf', 'p/scan.asc'), ['p/all.nwf']);
});

test('a joined project does not offer a backup beside its PLN', () => {
  assert.deepEqual(open('p/all.nwf', 'p/house.pln', 'p/House.BPN', 'p/older/house.bpn'),
    ['p/all.nwf', 'p/house.pln', 'p/older/house.bpn']);
});
