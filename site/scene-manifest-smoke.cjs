const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { readFile } = require('node:fs/promises');
const { extname, resolve, sep } = require('node:path');
const { chromium } = require('playwright');

const [frameworkDirectory] = process.argv.slice(2);
assert(frameworkDirectory, 'Usage: node scene-manifest-smoke.cjs <published scene-reader _framework directory>');
const framework = resolve(frameworkDirectory);
const source = resolve(__dirname, 'wwwroot');
const prefix = '/scene-reader/_framework/';
const mime = { '.js': 'text/javascript', '.wasm': 'application/wasm', '.json': 'application/json' };

(async () => {
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    if (path === '/') return response.writeHead(200, { 'Content-Type': 'text/html' }).end('<!DOCTYPE html>');
    const isFramework = path.startsWith(prefix);
    const root = isFramework ? framework : source;
    const filename = resolve(root, path.slice(isFramework ? prefix.length : 1));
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
      const page = await browser.newPage();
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
    } finally {
      await browser.close();
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
