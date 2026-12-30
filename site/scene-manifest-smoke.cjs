const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, extname, join, resolve, sep } = require('node:path');
const { chromium } = require('playwright');

const [frameworkDirectory] = process.argv.slice(2);
assert(frameworkDirectory, 'Usage: node scene-manifest-smoke.cjs <published scene-reader _framework directory>');
const framework = resolve(frameworkDirectory);
const source = resolve(__dirname, 'wwwroot');
const prefix = '/scene-reader/_framework/';
const mime = { '.js': 'text/javascript', '.wasm': 'application/wasm', '.json': 'application/json',
  '.html': 'text/html', '.css': 'text/css' };

async function openChoice(page, choice) {
  const picker = page.locator('#status-model');
  await picker.selectOption(choice);
  const previous = await page.locator('#viewer').getAttribute('src');
  await page.locator('#status-models button[type="submit"]').click();
  return openedVertexCount(page, previous);
}

async function openedVertexCount(page, previous) {
  await page.waitForFunction(src => {
    const viewer = document.querySelector('#viewer');
    return !viewer.hidden && viewer.getAttribute('src') !== src && document.querySelector('#cancel').hidden;
  }, previous, { timeout: 30000 });
  const metadata = await page.frameLocator('#viewer').locator('#ioviewer-meta').textContent();
  return JSON.parse(metadata).geometries.reduce((count, geometry) => count + geometry.positions.n / 3, 0);
}

async function checkDuplicateDrops(page) {
  const counts = [];
  for (const index of [0, 1]) {
    await page.evaluate(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(['v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n'], 'model.obj'));
      transfer.items.add(new File(['v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nf 1 2 3 4\n'], 'model.obj'));
      window.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, cancelable: true }));
    });
    counts.push(await openChoice(page, { index }));
  }
  assert.deepEqual(counts, [3, 4], 'Each same-named choice must open its own geometry');
  const labels = await page.locator('#status-model option').allTextContents();
  assert.notEqual(labels[0], labels[1], 'Same-named choices must have distinct labels');
  console.log('Same-named OBJ choices open 3 and 4 vertices respectively.');
}

function triangleGlb() {
  const json = JSON.stringify({ asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] }],
    bufferViews: [{ buffer: 0, byteLength: 36, target: 34962 }], buffers: [{ byteLength: 36 }] });
  const padded = json.padEnd(Math.ceil(json.length / 4) * 4);
  const packed = words => Buffer.from(new Uint32Array(words).buffer);
  const positions = Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer);
  return Buffer.concat([packed([0x46546c67, 2, 28 + padded.length + positions.length, padded.length, 0x4e4f534a]),
    Buffer.from(padded), packed([positions.length, 0x004e4942]), positions]);
}

function pointTile(count) {
  const feature = Buffer.from(JSON.stringify({ POINTS_LENGTH: count, POSITION: { byteOffset: 0 } }).padEnd(60));
  const points = Buffer.from(Float32Array.from({ length: count * 3 }, (_, axis) => Math.floor(axis / 3)).buffer);
  const header = Buffer.from(new Uint32Array([0x73746e70, 1, 28 + feature.length + points.length,
    feature.length, points.length, 0, 0]).buffer);
  return Buffer.concat([header, feature, points]);
}

function tileset(uri) {
  return JSON.stringify({ asset: { version: '1.0' }, geometricError: 0, root: {
    boundingVolume: { sphere: [0, 0, 0, 10] }, geometricError: 0, content: { uri },
  } });
}

async function checkTilesetFolder(page) {
  const folder = await mkdtemp(join(tmpdir(), 'viewer-tiles-'));
  try {
    await mkdir(join(folder, 'models'));
    await Promise.all([
      writeFile(join(folder, 'tile.pnts'), pointTile(2)),
      writeFile(join(folder, 'models', 'triangle.glb'), triangleGlb()),
      writeFile(join(folder, 'tileset.json'), tileset('tile.pnts')),
      writeFile(join(folder, 'models', 'child.pnts'), pointTile(3)),
      writeFile(join(folder, 'models', 'tileset.json'), tileset('child.pnts')),
    ]);
    const options = page.locator('#status-model option');
    const showTiles = page.getByRole('button', { name: 'Show nested tilesets, GLB and PNTS files' });
    const root = basename(folder);
    const chooseFolder = () => page.locator('#folder-input').setInputFiles(folder);
    await chooseFolder();
    assert(await showTiles.isVisible(), 'A tileset folder must offer access to its GLB and PNTS files');
    assert.deepEqual(await options.allTextContents(), [`${root}/tileset.json`]);
    assert.equal(await openChoice(page, { label: `${root}/tileset.json` }), 2);
    await chooseFolder();
    await showTiles.click();
    assert.deepEqual((await options.allTextContents()).sort(), [`${root}/models/child.pnts`,
      `${root}/models/tileset.json`, `${root}/models/triangle.glb`, `${root}/tile.pnts`, `${root}/tileset.json`]);
    assert.equal(await openChoice(page, { label: `${root}/models/tileset.json` }), 3);
    await chooseFolder();
    await showTiles.click();
    assert.equal(await openChoice(page, { label: `${root}/models/triangle.glb` }), 3);
    console.log('Folder picker opens the 2-point root tileset, 3-point nested tileset and 3-vertex GLB.');
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

async function checkLooseTilesetRetry(page) {
  const folder = await mkdtemp(join(tmpdir(), 'viewer-retry-'));
  try {
    const manifest = tileset('tile.pnts');
    const tile = pointTile(2);
    const drop = withTile => page.evaluate(({ manifest, tile, withTile }) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([manifest], 'tileset.json'));
      transfer.items.add(new File(['v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n'], 'unrelated.obj'));
      if (withTile) transfer.items.add(new File([new Uint8Array(tile)], 'tile.pnts'));
      window.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, cancelable: true }));
    }, { manifest, tile: [...tile], withTile });
    const retry = page.locator('#status-folder');
    const noGeometry = page.locator('#status[data-error]').filter({ hasText: 'no geometry to display' });
    const submit = page.locator('#status-models button[type="submit"]');
    await writeFile(join(folder, 'tileset.json'), manifest);

    // A real folder selection uses the provided tree; it is not a loose drop.
    await page.locator('#folder-input').setInputFiles(folder);
    await noGeometry.waitFor({ timeout: 30000 });
    assert(!(await retry.isVisible()), 'An empty tileset already selected as a folder does not prompt again');

    await drop(false);
    await page.locator('#status-model').selectOption({ label: 'tileset.json' });
    await submit.click();
    await noGeometry.waitFor({ timeout: 30000 });
    assert(await retry.isVisible(), 'A loose tileset selected alongside an unrelated OBJ must offer a folder retry');

    await Promise.all([writeFile(join(folder, 'tile.pnts'), tile), writeFile(join(folder, 'unrelated.glb'), triangleGlb())]);
    const previous = await page.locator('#viewer').getAttribute('src');
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), retry.click()]);
    await chooser.setFiles(folder);
    assert.equal(await openedVertexCount(page, previous), 2, 'The folder retry opens the requested tileset');

    await drop(true);
    assert.equal(await openChoice(page, { label: 'tileset.json' }), 2, 'Dropped tiles work without a folder picker');
    assert(!(await retry.isVisible()));
    console.log('Loose tileset drops offer a folder retry only when needed and open directly with their tile.');
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

(async () => {
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    if (path === '/reader-profile.js')
      return response.writeHead(200, { 'Content-Type': mime['.js'] }).end('export const threaded = false;');
    const isFramework = path.startsWith(prefix);
    const root = isFramework ? framework : source;
    const filename = resolve(root, path === '/' ? 'index.html' : path.slice(isFramework ? prefix.length : 1));
    try {
      assert(filename.startsWith(root + sep));
      const bytes = await readFile(filename);
      response.writeHead(200, { 'Content-Type': mime[extname(filename)] ?? 'application/octet-stream' }).end(bytes);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const browser = await chromium.launch({ executablePath: process.env.VIEWER_CHROME });
    try {
      const page = await browser.newPage({ locale: 'en-US', serviceWorkers: 'block' });
      await page.goto(`http://127.0.0.1:${server.address().port}/`);
      // Open both manifests from one mount, then damage only the unselected one.
      const results = await page.evaluate(async () => {
        const bounds = [0, 0, 0, 10, 10, 10];
        const ept = { bounds, boundsConforming: bounds, dataType: 'binary', hierarchyType: 'json', points: 2,
          span: 128, version: '1.1.0', schema: ['X', 'Y', 'Z'].map(name => ({ name, type: 'signed', size: 4 })) };
        const tileset = { asset: { version: '1.0' }, geometricError: 0, root: {
          boundingVolume: { box: [5, 5, 5, 5, 0, 0, 0, 5, 0, 0, 0, 5] }, geometricError: 0, content: { uri: 'tile.pnts' },
        } };
        const feature = JSON.stringify({ POINTS_LENGTH: 3, POSITION: { byteOffset: 0 } }).padEnd(60, ' ');
        const position = new Float32Array([3, 3, 3, 4, 4, 4, 5, 5, 5]);
        const header = new Uint32Array([0x73746e70, 1, 28 + feature.length + position.byteLength, feature.length, position.byteLength, 0, 0]);
        const item = (path, ...parts) => ({ path, file: new File(parts, path.split('/').pop()) });
        const files = [
          item('cloud/ept.json', JSON.stringify({ ...ept, extra: 'x'.repeat(9000) })),
          item('cloud/ept-hierarchy/0-0-0-0.json', '{"0-0-0-0":2}'),
          item('cloud/ept-data/0-0-0-0.bin', new Int32Array([1, 1, 1, 2, 2, 2])),
          item('cloud/tile.pnts', header, feature, position),
        ];
        async function open(name, manifest) {
          const worker = new Worker('./scene-reader.js', { type: 'module' });
          try {
            return await new Promise((resolve, reject) => {
              const timeout = setTimeout(() => reject(new Error(`Timed out opening ${name}`)), 30000);
              worker.onerror = event => { clearTimeout(timeout); reject(new Error(event.message)); };
              worker.onmessage = async ({ data }) => {
                if (data.progress) return;
                clearTimeout(timeout);
                resolve(data.html ? await data.html.text() : data.error || JSON.stringify(data.localized));
              };
              worker.postMessage({ path: `cloud/${name}`, files: [...files, item('cloud/tileset.json', manifest)] });
            });
          } finally {
            worker.terminate();
          }
        }
        const manifest = JSON.stringify(tileset);
        return [await open('ept.json', manifest), await open('tileset.json', manifest), await open('ept.json', '{ broken')];
      });
      const countPoints = result => {
        const metadata = result.match(/<script id="ioviewer-meta"[^>]*>(.*?)<\/script>/s)?.[1];
        assert(metadata, result.slice(0, 300));
        return JSON.parse(metadata).geometries.filter(geometry => geometry.kind === 'points')
          .reduce((count, geometry) => count + geometry.positions.n / 3, 0);
      };
      assert.equal(countPoints(results[0]), 2, 'The chosen EPT manifest opens the two EPT points');
      assert.equal(countPoints(results[1]), 3, 'The chosen tileset opens the three 3D Tiles points');
      assert.equal(countPoints(results[2]), 2, 'A broken neighboring tileset does not affect EPT');
      console.log('Browser output: EPT 2 points, tileset 3 points, EPT beside an invalid tileset 2 points.');
      await checkDuplicateDrops(page);
      await checkTilesetFolder(page);
      await checkLooseTilesetRetry(page);
    } finally {
      await browser.close();
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
