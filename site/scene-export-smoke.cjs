const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { extname, resolve, sep } = require('node:path');
const { chromium } = require('playwright');

const [framework, profile, one, two, lines] = process.argv.slice(2);
assert(lines, 'Usage: node scene-export-smoke.cjs <scene-reader _framework> <reader-profile.js> <one-triangle.nwc> <two-triangle.nwc> <line-only.nwc>');
const prefix = '/scene-reader/_framework/';
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm', '.json': 'application/json', '.css': 'text/css' };

(async () => {
  const caches = await Promise.all([one, two, lines].map(async path => [...await readFile(path)]));
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    const isFramework = path.startsWith(prefix);
    const root = isFramework ? resolve(framework) : resolve(__dirname, 'wwwroot');
    const file = resolve(root, path === '/' ? 'index.html' : path.slice(isFramework ? prefix.length : 1));
    try {
      assert(file.startsWith(root + sep));
      const bytes = await readFile(path === '/reader-profile.js' ? profile : file);
      response.writeHead(200, { 'Content-Type': mime[extname(file)] ?? 'application/octet-stream' }).end(bytes);
    } catch { response.writeHead(404).end(); }
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.VIEWER_CHROME });
    const page = await browser.newPage({ locale: 'en-US' });
    const url = `http://127.0.0.1:${server.address().port}/#export`;
    await page.goto(url);
    const results = await page.evaluate(async ([one, two, lines]) => {
      const item = (path, ...parts) => ({ path, file: new File(parts, path.split('/').pop()) });
      async function run(path, files, format) {
        const worker = new Worker('./scene-reader.js', { type: 'module' });
        try {
          return await new Promise((done, reject) => {
            const timer = setTimeout(() => reject(new Error(`Timed out: ${format || 'view'} ${path}`)), 30000);
            worker.onerror = event => { clearTimeout(timer); reject(new Error(event.message)); };
            worker.onmessage = async ({ data }) => {
              if (data.progress) return;
              clearTimeout(timer);
              const { file, html, ...status } = data;
              done({ ...status, text: await (file ?? html)?.text() });
            };
            worker.postMessage({ path, files, format, suffix: '.' + format });
          });
        } finally { worker.terminate(); }
      }
      const bounds = [0, 0, 0, 10, 10, 10];
      const ept = { bounds, boundsConforming: bounds, dataType: 'binary', hierarchyType: 'json', points: 2,
        span: 128, version: '1.1.0', schema: ['X', 'Y', 'Z'].map(name => ({ name, type: 'signed', size: 4 })), extra: 'x'.repeat(9000) };
      const tileset = { asset: { version: '1.0' }, geometricError: 0, root: {
        boundingVolume: { box: [5, 5, 5, 5, 0, 0, 0, 5, 0, 0, 0, 5] }, geometricError: 0, content: { uri: 'tile.pnts' },
      } };
      const feature = JSON.stringify({ POINTS_LENGTH: 3, POSITION: { byteOffset: 0 } }).padEnd(60, ' ');
      const positions = new Float32Array([3, 3, 3, 4, 4, 4, 5, 5, 5]);
      const header = new Uint32Array([0x73746e70, 1, 28 + feature.length + positions.byteLength, feature.length, positions.byteLength, 0, 0]);
      const clouds = [item('p/ept.json', JSON.stringify(ept)), item('p/ept-hierarchy/0-0-0-0.json', '{"0-0-0-0":2}'),
        item('p/ept-data/0-0-0-0.bin', new Int32Array([1, 1, 1, 2, 2, 2])), item('p/tile.pnts', header, feature, positions)];
      const rgb = item('rgb.xyz', '1 2 3 255 0 0\n4 5 6 0 255 0\n');
      const first = item('p/model.nwc', Uint8Array.from(one));
      const sub = item('p/sub/model.nwc', Uint8Array.from(two));
      const lineCache = item('p/line.nwc', Uint8Array.from(lines));
      const nwl = (entries, files, format) => run('p/site.nwl', [item('p/site.nwl', entries), ...files], format);
      const both = [...clouds, item('p/tileset.json', JSON.stringify(tileset))];
      const results = {
        ept: await run('p/ept.json', both, 'xyz'),
        tiles: await run('p/tileset.json', both, 'xyz'),
        brokenTiles: await run('p/ept.json', [...clouds, item('p/tileset.json', '{broken')], 'xyz'),
        brokenEpt: await run('p/tileset.json', [...both.slice(1), item('p/ept.json', '{broken')], 'xyz'),
        rgbScene: await run(rgb.path, [rgb], 'scene'), rgbHtml: await run(rgb.path, [rgb], 'html'),
        lineObj: await nwl('line.nwc', [lineCache], 'obj'),
      };
      for (const format of ['obj', 'ifc', 'ifc4']) {
        results[format + 'Ambiguous'] = await nwl('C:\\old\\model.nwc', [first, sub], format);
        results[format + 'Alias'] = await nwl('model.nwc\nMODEL.NWC\nC:\\old\\model.nwc', [first], format);
        results[format + 'Explicit'] = await nwl('sub/model.nwc', [first, sub], format);
        results[format + 'Partial'] = await nwl('model.nwc\nC:\\old\\model.nwc', [first, sub], format);
      }
      const upper = item('p/Sub/model.nwc', Uint8Array.from(one));
      const other = item('p/sub/other.nwc', Uint8Array.from(two));
      const moved = item('p/moved/model.nwc', Uint8Array.from(two));
      for (const format of [undefined, 'obj', 'ifc', 'ifc4']) {
        const key = format ?? 'view';
        results[key + 'AmbiguousDirectory'] = await nwl('SUB/model.nwc', [upper, other, moved], format);
        results[key + 'ExactDirectory'] = await nwl('Sub/MODEL.NWC', [upper, sub], format);
        results[key + 'MissingCache'] = await nwl('model.rvt', [item('p/model.rvt', 'native source')], format);
        for (const [index, order] of [[one, two], [two, one]].entries()) {
          const { distinctDroppedPaths } = await import('./dropped-files.js');
          const caches = order.map(bytes => item('model.nwc', Uint8Array.from(bytes)));
          results[key + 'Loose' + index] = await run('site.nwl',
            distinctDroppedPaths([item('site.nwl', '1/model.nwc'), ...caches]), format);
        }
        results[key + 'RealNumbered'] = await nwl('1/model.nwc',
          [first, item('p/1/model.nwc', Uint8Array.from(two))], format);
      }
      for (const format of ['ifc', 'ifc4']) {
        results[format + 'Lines'] = await nwl('line.nwc', [lineCache], format);
        results[format + 'Mixed'] = await nwl('model.nwc\nline.nwc', [first, lineCache], format);
      }
      return results;
    }, caches);
    const failures = [];
    function check(label, run) {
      try { run(); console.log(`${label}: passed`); }
      catch (error) { failures.push(label); console.error(`${label}: ${error.message}`); }
    }
    const records = (result, pattern) => {
      assert(result.text, JSON.stringify(result));
      return [...result.text.matchAll(pattern)].length;
    };
    check('selected dataset drives point export', () => {
      for (const [name, values] of [['ept', [1, 2]], ['tiles', [3, 4, 5]], ['brokenTiles', [1, 2]], ['brokenEpt', [3, 4, 5]]]) {
        const result = results[name];
        assert(result.text, JSON.stringify(result));
        assert.deepEqual(result.text.trim().split(/\r?\n/).map(row => row.split(/\s+/).map(Number)),
          values.map(value => [value, value, value]), name);
      }
    });
    check('IOScene reports lost point colours, HTML keeps them', () => {
      assert(results.rgbScene.text, JSON.stringify(results.rgbScene));
      assert.match(results.rgbScene.diagnostics, /colou?r/i);
      assert.doesNotMatch(results.rgbHtml.diagnostics, /colou?r/i);
      const metadata = results.rgbHtml.text.match(/<script id="ioviewer-meta"[^>]*>(.*?)<\/script>/s)?.[1];
      assert(metadata && JSON.parse(metadata).geometries.some(geometry => geometry.colors?.n === 6), metadata);
    });
    for (const format of ['obj', 'ifc', 'ifc4']) check(`NWL resolution in ${format}`, () => {
      const count = format === 'obj' ? /^f /gm : /^#\d+=IFCPRODUCTDEFINITIONSHAPE\(/gm;
      assert.equal(results[format + 'Ambiguous'].localized?.key, 'view.missingFiles');
      assert.equal(results[format + 'Ambiguous'].missingFiles, true);
      assert.equal(records(results[format + 'Alias'], count), 1);
      assert.equal(records(results[format + 'Explicit'], count), 2);
      assert.equal(records(results[format + 'Partial'], count), 1);
      assert.match(results[format + 'Partial'].diagnostics, /NWL entry not found/);
      assert.equal(results[format + 'Partial'].missingFiles, true);
    });
    for (const format of ['view', 'obj', 'ifc', 'ifc4']) check(`NWL directory lookup in ${format}`, () => {
      for (const suffix of ['AmbiguousDirectory', 'MissingCache', 'Loose0', 'Loose1']) {
        const result = results[format + suffix];
        assert.equal(result.localized?.key, 'view.missingFiles', `${suffix}: ${result.error ?? 'opened'}`);
        assert.equal(result.missingFiles, true, suffix);
        assert.equal(result.text, undefined, suffix);
      }
      const exact = results[format + 'ExactDirectory'];
      assert(exact.text, JSON.stringify(exact));
      assert.equal(exact.missingFiles, false);
      const numbered = results[format + 'RealNumbered'];
      assert(numbered.text, JSON.stringify(numbered));
      assert.equal(numbered.missingFiles, false);
      if (format !== 'view') {
        const pattern = format === 'obj' ? /^f /gm : /^#\d+=IFCPRODUCTDEFINITIONSHAPE\(/gm;
        assert.equal(records(exact, pattern), 1);
        assert.equal(records(numbered, pattern), 2);
      }
    });
    for (const [format, schema] of [['ifc', 'IFC2X3'], ['ifc4', 'IFC4']]) check(`geometric ${schema} output`, () => {
      assert.equal(records(results.lineObj, /^l /gm), 2);
      assert.equal(results[format + 'Lines'].localized?.key, 'view.noGeometry');
      assert.equal(results[format + 'Lines'].text, undefined);
      const mixed = results[format + 'Mixed'];
      assert.match(mixed.text, new RegExp(`FILE_SCHEMA\\(\\('${schema}'\\)\\)`));
      assert.equal(records(mixed, /^#\d+=IFCPRODUCTDEFINITIONSHAPE\(/gm), 1);
      assert.match(mixed.diagnostics, /1 of 2 .*mesh/i);
      assert.doesNotMatch(results[format + 'Explicit'].diagnostics, /source meshes/);
    });
    async function pick(selector, entries) {
      await page.locator(selector).evaluate((input, entries) => {
        const files = new DataTransfer();
        for (const [path, data] of entries) {
          const file = new File([Array.isArray(data) ? Uint8Array.from(data) : data], path.split('/').pop());
          Object.defineProperty(file, 'webkitRelativePath', { value: path });
          files.items.add(file);
        }
        input.files = files.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }, entries);
    }
    await pick('#operation-input', [['wanted.nwl', 'model.nwc']]);
    await pick('#operation-folder', [['wrong/aaa.nwl', 'model.nwc']]);
    const miss = await page.locator('#operation-status').textContent();
    await pick('#operation-folder', [['right/aaa.nwl', 'model.nwc'], ['right/wanted.nwl', 'model.nwc']]);
    check('folder retry retains the requested name', () => assert.match(miss, /wanted\.nwl/));
    const chosen = await page.locator('#operation-file').textContent();
    check('folder retry selects the requested model', () => assert.equal(chosen, 'wanted.nwl'));

    function tile(count) {
      const feature = Buffer.from(JSON.stringify({ POINTS_LENGTH: count, POSITION: { byteOffset: 0 } }).padEnd(60));
      const points = Buffer.from(Float32Array.from({ length: count * 3 }, (_, i) => 1 + Math.floor(i / 3)).buffer);
      const header = Buffer.from(new Uint32Array([0x73746e70, 1, 28 + feature.length + points.length,
        feature.length, points.length, 0, 0]).buffer);
      return [...Buffer.concat([header, feature, points])];
    }
    const manifest = JSON.stringify({ asset: { version: '1.0' }, geometricError: 0, root: {
      boundingVolume: { sphere: [0, 0, 0, 10] }, geometricError: 0, content: { uri: 'tile.pnts' },
    } });
    const complete = [['survey/tileset.json', manifest], ['survey/tile.pnts', tile(2)]];
    async function runXyz() {
      await page.locator('#format-list input[value=xyz]').check();
      await page.locator('#run-operation').click();
      await page.locator('#cancel-operation').waitFor({ state: 'hidden' });
    }
    async function downloadXyz() {
      const link = page.locator('#operation-downloads a');
      if (!await link.count()) return await page.locator('#operation-status').textContent();
      const downloading = page.waitForEvent('download');
      await link.click();
      const text = await readFile(await (await downloading).path(), 'utf8');
      return text.trim().split(/\r?\n/).map(row => row.split(/\s+/).map(Number));
    }

    await page.reload();
    await page.evaluate(manifest => {
      const files = new DataTransfer();
      files.items.add(new File([manifest], 'tileset.json'));
      files.items.add(new File(['9 9 9\n'], 'unrelated.xyz'));
      window.dispatchEvent(new DragEvent('drop', { dataTransfer: files, cancelable: true }));
    }, manifest);
    await runXyz();
    const retryStatus = await page.locator('#operation-status').textContent();
    const bounds = [0, 0, 0, 10, 10, 10];
    const ept = JSON.stringify({ bounds, boundsConforming: bounds, dataType: 'binary', hierarchyType: 'json',
      points: 1, span: 128, version: '1.1.0', schema: ['X', 'Y', 'Z'].map(name => ({ name, type: 'signed', size: 4 })) });
    await pick('#operation-folder', [...complete, ['survey/ept.json', ept],
      ['survey/ept-hierarchy/0-0-0-0.json', '{"0-0-0-0":1}'],
      ['survey/ept-data/0-0-0-0.bin', [...new Uint8Array(new Int32Array([9, 9, 9]).buffer)]]]);
    const retryChoice = await page.locator('#operation-file').textContent();
    await runXyz();
    const retryPoints = await downloadXyz();
    check('incomplete loose tileset retries the same dataset in a folder', () => {
      assert.match(retryStatus, /Choose the folder/);
      assert.equal(retryChoice, 'tileset.json');
      assert.deepEqual(retryPoints, [[1, 1, 1], [2, 2, 2]]);
    });

    await page.reload();
    await pick('#operation-folder', [complete[0]]);
    await runXyz();
    const folderStatus = await page.locator('#operation-status').textContent();
    check('incomplete folder does not trigger a loose-file retry', () => assert.doesNotMatch(folderStatus, /Choose the folder/));

    await page.reload();
    const rootTileset = 'survey/tileset.json';
    const nestedTileset = 'survey/nested/tileset.json';
    await pick('#operation-folder', [...complete, [nestedTileset, manifest], ['survey/nested/tile.pnts', tile(3)]]);
    const picker = page.locator('#operation-model');
    const modelPaths = () => picker.locator('option').allTextContents();
    const compact = await modelPaths();
    check('the compact Export list contains only the root tileset', () => assert.deepEqual(compact, [rootTileset]));
    const expandTiles = page.getByRole('button', { name: 'Show nested tilesets, GLB and PNTS files' });
    if (await expandTiles.isVisible()) {
      await expandTiles.click();
      const expanded = await modelPaths();
      const selected = await picker.locator('option:checked').textContent();
      await runXyz();
      const rootPoints = await downloadXyz();
      await picker.selectOption({ label: nestedTileset });
      await runXyz();
      const nestedPoints = await downloadXyz();
      check('expanded Export lists and exports independent nested tilesets', () => {
        assert.deepEqual(expanded.sort(), ['survey/nested/tile.pnts', nestedTileset, 'survey/tile.pnts', rootTileset]);
        assert.equal(selected, rootTileset);
        assert.deepEqual(rootPoints, [[1, 1, 1], [2, 2, 2]]);
        assert.deepEqual(nestedPoints, [[1, 1, 1], [2, 2, 2], [3, 3, 3]]);
      });
    } else check('expanded Export lists and exports independent nested tilesets', () => assert.fail('No expand button'));

    await page.reload();
    await page.evaluate(() => {
      const files = new DataTransfer();
      for (const x of [11, 21]) files.items.add(new File([
        `ply\nformat ascii 1.0\nelement vertex 1\nproperty float x\nproperty float y\nproperty float z\nend_header\n${x} 2 3\n`,
      ], 'cloud.ply'));
      window.dispatchEvent(new DragEvent('drop', { dataTransfer: files, cancelable: true }));
    });
    const choices = page.locator('#operation-model');
    await choices.waitFor();
    const exported = [];
    for (const index of ['0', '1']) {
      await choices.selectOption(index);
      await page.locator('#format-list input[value=xyz]').check();
      await page.locator('#run-operation').click();
      const result = page.locator('#operation-downloads a, #operation-downloads [data-error]').first();
      await result.waitFor();
      if (await result.evaluate(node => node.tagName === 'A')) {
        const downloading = page.waitForEvent('download');
        await result.click();
        exported.push((await readFile(await (await downloading).path(), 'utf8')).trim().split(/\s+/).map(Number));
      } else exported.push(await result.textContent());
    }
    check('same-named dropped files export their own points', () => assert.deepEqual(exported, [[11, 2, 3], [21, 2, 3]]));

    for (const selection of ['file', 'folder']) for (const fails of [false, true]) {
      await page.reload();
      await page.evaluate(() => {
        let sent = false;
        const entry = { isDirectory: true, createReader: () => ({ readEntries(resolve, reject) {
          if (sent) return resolve([]);
          window.finishDrop = fails => {
            sent = true;
            if (fails) reject(new Error('Old drop failed'));
            else resolve([{ isFile: true, fullPath: '/old/wanted.nwl', file: done => done(new File(['old'], 'wanted.nwl')) }]);
          };
        } }) };
        const event = new Event('drop', { cancelable: true });
        Object.defineProperty(event, 'dataTransfer', { value: {
          types: ['Files'], files: [], items: [{ kind: 'file', webkitGetAsEntry: () => entry }],
        } });
        window.dispatchEvent(event);
      });
      await pick('#operation-input', [['wanted.nwl', 'model.nwc']]);
      if (selection === 'folder') await pick('#operation-folder', [['wrong/other.nwl', 'model.nwc']]);
      const before = await page.locator('#operation-status').textContent();
      const fileBefore = await page.locator('#operation-file').textContent();
      await page.evaluate(async fails => {
        window.finishDrop(fails);
        await new Promise(resolve => setTimeout(resolve, 0));
      }, fails);
      const after = await page.locator('#operation-status').textContent();
      const fileAfter = await page.locator('#operation-file').textContent();
      check(`newer ${selection} survives an old drop ${fails ? 'failure' : 'completion'}`, () => {
        assert.match(before, /wanted\.nwl/);
        assert.equal(after, before);
        assert.equal(fileAfter, fileBefore);
      });
    }

    await page.reload();
    await pick('#operation-folder', [
      ['folder/Scan/Scans/1/Params', 'NumRows=1 NumCols=2 RowStartAngle=0 RowEndAngle=1 ColEndAngle=1'],
      ['folder/Scan/Scans/1/ScanDataStream0', [100, 0, 30, 0, 200, 0, 40, 0]],
    ]);
    const faro = await page.locator('#operation-file').textContent();
    const xyz = page.locator('#format-list input[value=xyz]');
    if (await xyz.count()) {
      await xyz.check();
      await page.locator('#run-operation').click();
      await page.waitForSelector('#operation-downloads a, #operation-downloads [data-error]');
      const link = page.locator('#operation-downloads a');
      if (await link.count()) {
        const downloading = page.waitForEvent('download');
        await link.click();
        const download = await downloading;
        const xyzText = await readFile(await download.path(), 'utf8');
        check('extensionless FARO exports two XYZ points', () => {
          assert.equal(download.suggestedFilename(), 'Scan.xyz');
          assert.equal(xyzText.trim().split(/\r?\n/).length, 2);
        });
      } else check('extensionless FARO exports XYZ', () => assert.fail('The export did not produce a download'));
    } else check('extensionless FARO offers export formats', () => assert.fail(faro));
    assert.deepEqual(failures, []);
  } finally {
    await browser?.close();
    await new Promise(done => server.close(done));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
