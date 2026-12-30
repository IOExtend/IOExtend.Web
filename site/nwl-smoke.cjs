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
      ['explicit', 'sub\\model.nwc', selected, 2, false],
      ['same cache', 'model.nwc\nMODEL.NWC\nsub/model.nwc', { 'model.nwc': oneMesh, 'sub/keep.txt': null }, 1, false],
      ['distinct caches', 'model.nwc\nsub/model.nwc', selected, 3, false],
      ['native source absent', 'SUB/MODEL.RVT', selected, 2, false],
      ['native cache moved', 'C:\\old\\model.rvt', { 'sub/model.nwc': twoMeshes }, 2, false],
      ['native and direct cache aliases', 'sub/model.rvt\nSUB/MODEL.NWC', { 'sub/Model.NWC': twoMeshes }, 2, false],
      ['native cache from another source', 'sub/other.rvt', { 'sub/other.nwc': twoMeshes }, 0, false],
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
        await page.waitForFunction(() => !document.querySelector('#viewer').hidden ||
          document.querySelector('#status').textContent.startsWith('Could not open'), { }, { timeout: 20_000 });
        assert.equal(scene?.instances ?? 0, instances, `${label}: scene instances`);
        assert.equal(await page.locator('#status-folder').isVisible(), missing, `${label}: folder action`);
        if (missing) assert.match(await page.locator('#status').textContent(), /files that were not selected/);
        if (label === 'partial') {
          const choosing = page.waitForEvent('filechooser');
          await page.locator('#status-folder').click();
          const reported = page.waitForEvent('console', message => message.text().startsWith('IOExtend scene '));
          await (await choosing).setFiles(path.join(directory, '1'));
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
    assert.equal(failures.length, 0, `${failures.length} NWL cases failed`);

    // A case-insensitive host filesystem cannot make these siblings; the browser mount can.
    const page = await context.newPage();
    await page.goto(url);
    const reported = page.waitForEvent('console', message => message.text().startsWith('IOExtend scene '));
    const result = await page.evaluate(async ([one, two]) => {
      const worker = new Worker('./scene-reader.js', { type: 'module' });
      try {
        return await new Promise((resolve, reject) => {
          worker.addEventListener('error', reject, { once: true });
          worker.onmessage = ({ data }) => {
            if (!data.progress) resolve({ missingFiles: data.missingFiles, opened: !!data.html, error: data.error });
          };
          worker.postMessage({ path: 'p/all.nwl', files: [
            { path: 'p/all.nwl', file: new File(['model.nwc\nMODEL.NWC\nModel.nwc'], 'all.nwl') },
            { path: 'p/model.nwc', file: new File([Uint8Array.from(one)], 'model.nwc') },
            { path: 'p/MODEL.NWC', file: new File([Uint8Array.from(two)], 'MODEL.NWC') },
          ] });
        });
      } finally { worker.terminate(); }
    }, await Promise.all([oneMesh, twoMeshes].map(async name => [...await readFile(name)])));
    assert.equal(result.opened, true, result.error);
    assert.equal(result.missingFiles, true, 'the folded spelling is ambiguous');
    const scene = JSON.parse((await reported).text().slice('IOExtend scene '.length));
    assert.equal(scene.instances, 3, 'both exact spellings load their own geometry');
    console.log('case-distinct siblings: passed');
  } finally {
    await browser?.close();
    await rm(directory, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
