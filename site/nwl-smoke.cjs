const assert = require('node:assert/strict');
const { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

const [url, oneMesh, twoMeshes] = process.argv.slice(2);
assert(url && oneMesh && twoMeshes,
  'Usage: node nwl-smoke.cjs <site-url> <one-mesh-nwc> <two-mesh-nwc>; both caches must record model.rvt as their source');

(async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'ioextend-nwl-'));
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.VIEWER_CHROME });
    const context = await browser.newContext({ locale: 'en-US' });
    const selected = { 'model.nwc': oneMesh, 'sub/model.nwc': twoMeshes };
    const cases = [
      ['ambiguous', 'C:\\old\\model.nwc', selected, 0, true],
      ['drive root with parent segment', 'C:\\..\\model.nwc', selected, 0, true],
      ['stale drive with a unique cache', 'C:\\..\\model.nwc', { 'sub/model.nwc': twoMeshes }, 2, false],
      ['drive-relative cache', 'C:model.nwc', { 'sub/model.nwc': twoMeshes }, 2, false],
      ['drive-relative native source', 'C:model.rvt', { 'sub/model.nwc': twoMeshes }, 2, false],
      ['drive-relative ambiguous cache ignores local spelling', 'C:sub/model.nwc', selected, 0, true],
      ['stale UNC with ambiguous caches', '\\\\server\\share\\model.nwc', selected, 0, true],
      ['stale UNC with a unique cache', '\\\\server\\share\\model.nwc', { 'sub/model.nwc': twoMeshes }, 2, false],
      ['explicit', 'sub\\model.nwc', selected, 2, false],
      ['same cache', 'model.nwc\nMODEL.NWC\nsub/model.nwc', { 'model.nwc': oneMesh, 'sub/keep.txt': null }, 1, false],
      ['distinct caches', 'model.nwc\nsub/model.nwc', selected, 3, false],
      ['native source absent', 'SUB/MODEL.RVT', selected, 2, false],
      ['native cache moved', 'C:\\old\\model.rvt', { 'sub/model.nwc': twoMeshes }, 2, false],
      ['native and direct cache aliases', 'sub/model.rvt\nSUB/MODEL.NWC', { 'sub/Model.NWC': twoMeshes }, 2, false],
      ['native cache from another source', 'sub/other.rvt', { 'sub/other.nwc': twoMeshes }, 0, false],
      ['native cache missing', 'sub/model.rvt', { 'sub/model.rvt': null }, 0, true],
      ['moved native source without a cache', 'old/model.rvt', { 'sub/model.rvt': null }, 0, true],
      ['selected native source pins its cache folder', 'sub/model.rvt', { 'sub/model.rvt': null, 'model.nwc': oneMesh }, 0, true],
      ['unsupported entry is not a missing cache', 'notes.txt', { 'notes.txt': null }, 0, false],
      ['native cache unreadable', 'sub/model.rvt', { 'sub/model.rvt': null, 'sub/model.nwc': null }, 0, false],
      ['only an unreadable orphan cache', 'sub/model.rvt', { 'sub/model.nwc': null }, 0, false],
      ['valid model and unreadable orphan cache', 'valid.nwc\nsub/model.rvt', { 'valid.nwc': oneMesh, 'sub/model.nwc': null }, 1, false],
      ['unreadable orphan cache and independent missing entry', 'valid.nwc\nsub/model.rvt\nabsent.nwc',
        { 'valid.nwc': oneMesh, 'sub/model.nwc': null }, 1, true],
      ['unreadable orphan cache and missing selected native cache', 'valid.nwc\nsub/model.rvt\nother.rvt',
        { 'valid.nwc': oneMesh, 'sub/model.nwc': null, 'other.rvt': null }, 1, true],
      ['missing', 'sub/absent.nwc', selected, 0, true],
      ['partial', 'model.nwc\nsub/absent.nwc', selected, 1, true],
    ];
    const failures = [];
    for (const [index, [label, entries, files, instances, missing]] of cases.entries()) {
      const folder = path.join(directory, String(index));
      await mkdir(folder);
      await writeFile(path.join(folder, 'all.nwl'), entries);
      for (const [name, source] of Object.entries(files)) {
        const destination = path.join(folder, name);
        await mkdir(path.dirname(destination), { recursive: true });
        if (source) await copyFile(source, destination);
        else await writeFile(destination, '');
      }
      const page = await context.newPage();
      let scene;
      page.on('console', message => {
        if (message.text().startsWith('IOExtend scene ')) scene = JSON.parse(message.text().slice('IOExtend scene '.length));
      });
      try {
        await page.goto(url);
        await page.locator('#folder-input').setInputFiles(folder);
        if (await page.locator('#status-models').isVisible()) {
          const list = page.locator('#status-model option').filter({ hasText: /\/all\.nwl$/ });
          await page.locator('#status-model').selectOption(await list.getAttribute('value'));
          await page.locator('#status-models button[type="submit"]').click();
        }
        await page.waitForFunction(() => !document.querySelector('#viewer').hidden ||
          document.querySelector('#status').textContent.startsWith('Could not open'), { }, { timeout: 20_000 });
        assert.equal(scene?.instances ?? 0, instances, `${label}: scene instances`);
        assert.equal(await page.locator('#status-folder').isVisible(), missing, `${label}: folder action`);
        if (missing) assert.match(await page.locator('#status').textContent(), /files that were not selected/);
        if (label === 'partial') {
          const choosing = page.waitForEvent('filechooser');
          await page.locator('#status-folder').click();
          const reported = page.waitForEvent('console', message => message.text().startsWith('IOExtend scene '));
          await (await choosing).setFiles(path.join(directory, String(cases.findIndex(([name]) => name === 'explicit'))));
          await reported;
          await page.locator('#cancel').waitFor({ state: 'hidden' });
          assert.equal(scene?.instances, 2, 'the retry opens the same list in the replacement folder');
          assert.equal(await page.locator('#status-folder').isVisible(), false);
        }
        console.log(`${label}: passed`);
      } catch (error) {
        failures.push(error);
        console.error(`${label}: ${error.message}`);
      } finally {
        await page.close();
      }
    }
    // A case-insensitive host filesystem cannot make these siblings; the browser mount can.
    const page = await context.newPage();
    await page.goto(url);
    let scene;
    page.on('console', message => {
      if (message.text().startsWith('IOExtend scene ')) scene = JSON.parse(message.text().slice('IOExtend scene '.length));
    });
    const bytes = await Promise.all([oneMesh, twoMeshes].map(async name => [...await readFile(name)]));
    for (const [label, entries, files, instances, missing] of [
      ['case-distinct files', 'model.nwc\nMODEL.NWC\nModel.nwc', { 'p/model.nwc': 0, 'p/MODEL.NWC': 1 }, 3, true],
      ['exact folder lacks cache', 'sub/model.nwc', { 'p/sub/keep.txt': null, 'p/SUB/model.nwc': 0, 'p/other/model.nwc': 1 }, 0, true],
      ['folded filename in exact folder', 'sub/model.nwc', { 'p/sub/Model.NWC': 1, 'p/SUB/model.nwc': 0 }, 2, false],
      ['native cache in exact folder', 'sub/model.rvt', { 'p/sub/Model.NWC': 1, 'p/SUB/model.nwc': 0 }, 2, false],
      ['unique moved cache after exact folder misses', 'sub/model.nwc', { 'p/sub/keep.txt': null, 'p/SUB/model.nwc': 1 }, 2, false],
      ['unique moved cache when a stated directory is a file', 'sub/model.nwc', { 'p/sub': null, 'p/other/model.nwc': 1 }, 2, false],
      ['UNC share that resembles the browser mount', '\\\\input\\p\\model.nwc', { 'p/model.nwc': 0, 'p/other/model.nwc': 1 }, 0, true],
    ]) {
      scene = undefined;
      try {
        const result = await page.evaluate(async ({ entries, files, bytes }) => {
          const worker = new Worker('./scene-reader.js', { type: 'module' });
          try {
            return await new Promise((resolve, reject) => {
              const timer = setTimeout(() => reject(new Error('Scene reader timed out')), 20_000);
              worker.onerror = event => { clearTimeout(timer); reject(new Error(event.message)); };
              worker.onmessage = ({ data }) => {
                if (data.progress) return;
                clearTimeout(timer);
                resolve({ missingFiles: data.missingFiles, opened: !!data.html, error: data.error });
              };
              worker.postMessage({ path: 'p/all.nwl', files: [
                { path: 'p/all.nwl', file: new File([entries], 'all.nwl') },
                ...Object.entries(files).map(([path, index]) => ({
                  path, file: new File(index === null ? [] : [Uint8Array.from(bytes[index])], path.split('/').pop()),
                })),
              ] });
            });
          } finally { worker.terminate(); }
        }, { entries, files, bytes });
        assert.equal(result.opened, instances > 0, result.error);
        assert.equal(result.missingFiles, missing);
        assert.equal(scene?.instances ?? 0, instances);
        console.log(`${label}: passed`);
      } catch (error) {
        failures.push(error);
        console.error(`${label}: ${error.message}`);
      }
    }
    for (const [label, lists, caches, choice, instances, missing] of [
      ['loose duplicate caches, one mesh first', ['1/model.nwc'], [['model.nwc', 0], ['model.nwc', 1]], 'all.nwl', 0, true],
      ['loose duplicate caches, two meshes first', ['1/model.nwc'], [['model.nwc', 1], ['model.nwc', 0]], 'all.nwl', 0, true],
      ['numbered list choice uses the loose drop root', ['model.nwc', 'MODEL.NWC'],
        [['model.nwc', 0], ['MODEL.NWC', 1]], '2/all.nwl', 2, false],
    ]) {
      scene = undefined;
      try {
        await page.reload();
        await page.evaluate(({ lists, caches, bytes }) => {
          const transfer = new DataTransfer();
          for (const entries of lists) transfer.items.add(new File([entries], 'all.nwl'));
          for (const [name, index] of caches) transfer.items.add(new File([Uint8Array.from(bytes[index])], name));
          window.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, cancelable: true }));
        }, { lists, caches, bytes });
        await page.locator('#status-model').selectOption({ label: choice });
        await page.locator('#status-models button[type="submit"]').click();
        await page.waitForFunction(() => !document.querySelector('#viewer').hidden ||
          document.querySelector('#status').textContent.startsWith('Could not open'), {}, { timeout: 20_000 });
        assert.equal(scene?.instances ?? 0, instances, `${label}: scene instances`);
        assert.equal(await page.locator('#status-folder').isVisible(), missing, `${label}: folder action`);
        console.log(`${label}: passed`);
      } catch (error) {
        failures.push(error);
        console.error(`${label}: ${error.message}`);
      }
    }
    const standalone = path.join(directory, 'standalone');
    await mkdir(standalone);
    await writeFile(path.join(standalone, 'all.nwl'), 'model.nwc');
    await copyFile(oneMesh, path.join(standalone, 'model.nwc'));
    await copyFile(twoMeshes, path.join(standalone, 'independent.nwd'));
    const picker = await context.newPage();
    await picker.goto(url);
    await picker.locator('#folder-input').setInputFiles(standalone);
    const choices = picker.locator('#status-model option');
    assert.deepEqual((await choices.allTextContents()).sort(),
      ['standalone/all.nwl', 'standalone/independent.nwd', 'standalone/model.nwc']);
    const independent = choices.filter({ hasText: /\/independent\.nwd$/ });
    await picker.locator('#status-model').selectOption(await independent.getAttribute('value'));
    const reported = picker.waitForEvent('console', message => message.text().startsWith('IOExtend scene '));
    await picker.locator('#status-models button[type="submit"]').click();
    await picker.locator('#viewer').waitFor({ state: 'visible' });
    assert.equal(JSON.parse((await reported).text().slice('IOExtend scene '.length)).instances, 2);
    await picker.close();
    console.log('independent NWD in the folder picker: passed');
    assert.equal(failures.length, 0, `${failures.length} NWL cases failed`);
  } finally {
    await browser?.close();
    await rm(directory, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
