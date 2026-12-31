const assert = require('node:assert/strict');
const { stat } = require('node:fs/promises');
const { basename } = require('node:path');
const { chromium } = require('playwright');

const [url, smallUnknown, largeUnknown, smallFeet, largeFeet, siblingFeet, smallLines, largeLines, oversizeLines, smallUnknownNwd] = process.argv.slice(2);
const { NAVISWORKS_NWD_CONTROL: nwdControl, NAVISWORKS_NWD_UNUSED: nwdUnused } = process.env;
// The model of the large unknown fixture with more than 2 GiB of inflated streams in total, each below the limit of one stream.
const overBudget = process.env.NAVISWORKS_OVER_BUDGET;
// A large feet model with the placed solid of the other feet fixtures and another element placed as lines only.
const mixed = process.env.NAVISWORKS_MIXED;
assert(url && (largeLines || (nwdControl && nwdUnused) || overBudget || mixed), 'Usage: node navisworks-view-smoke.cjs <site-url> <small-unknown.nwc> <large-unknown.nwc> <small-feet.nwc> <large-feet.nwc> <large-sibling-feet.nwc> <small-lines.nwc> <large-lines.nwc> [oversize-lines.nwc] [small-unknown.nwd]');
// Both NWD fixtures exceed the paging cutoff and are identical except for the extra unused
// stream (at least 192 MiB inflated) in NAVISWORKS_NWD_UNUSED. Their length unit is unknown.
assert.equal(!!nwdControl, !!nwdUnused, 'Supply both NWD fixtures for the no-OPFS memory check.');
const cutoff = 32 * 1024 * 1024;
const timeout = 90_000;
const distance = 'button[data-tool="distance"]';
// Triangle fixtures span three source units in X. Both paged feet fixtures have a placed solid owned by
// Fire wall, with Fire rating = 2h on Fire wall and Finish = painted on the solid itself. In one the solid
// is a child of Fire wall; in the sibling one it is a later sibling that repeats the element of Fire wall.

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.VIEWER_CHROME,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  try {
    const failures = [];
    const nwdHeap = [];
    for (const [model, large, lines, unknown, refused, denyOpfs] of [
      [smallUnknown, false, false, true], [largeUnknown, true, false, true],
      [smallFeet, false, false, false], [largeFeet, true, false, false], [siblingFeet, true, false, false],
      [smallLines, false, true, false], [largeLines, true, true, false],
      [oversizeLines, true, true, false, /paged viewer only displays triangle meshes/i], [smallUnknownNwd, false, false, true],
      [nwdControl, true, false, true, false, true], [nwdUnused, true, false, true, false, true],
      [overBudget, true, false, true], [mixed, true, false, false],
    ]) {
      if (!model) continue;
      const page = await browser.newPage({ locale: 'en-US', serviceWorkers: 'block' });
      try {
        assert.equal((await stat(model)).size >= cutoff, large, `Wrong size: ${model}`);
        const paged = large && !lines && !denyOpfs;
        let peak = 0;
        if (denyOpfs) {
          await page.addInitScript(() => {
            StorageManager.prototype.getDirectory = async () => {
              throw new DOMException('OPFS disabled for this test', 'SecurityError');
            };
          });
          page.on('console', message => {
            const prefix = 'IOExtend memory ';
            if (message.text().startsWith(prefix)) {
              const { wasmBytes } = JSON.parse(message.text().slice(prefix.length));
              peak = Math.max(peak, wasmBytes);
            }
          });
        }
        await page.goto(url);
        await page.locator('#site-language').selectOption('en');
        await page.locator('#file-input').setInputFiles(model);
        const opened = page.locator('#model-name').getByText(basename(model), { exact: true });
        const error = page.locator('#status[data-error]');
        await opened.or(error).waitFor({ timeout });
        if (refused) {
          assert(await error.isVisible(), `Opened ${basename(model)} instead of refusing it.`);
          assert.match(await error.textContent(), refused);
          console.log(`PASS ${basename(model)}: ${await error.textContent()}`);
          continue;
        }
        assert(await opened.isVisible(), await page.locator('#status').textContent());
        const frame = await (await page.locator('#viewer').elementHandle()).contentFrame();
        const geometry = await frame.evaluate(() => {
          const view = window.__ioviewerMeshLod;
          if (view) {
            const element = view.manifest.elements.find(e => e.min[0] < e.max[0]);
            return { paged: true, triangles: view.stats().triangles, width: element.max[0] - element.min[0],
              empty: view.manifest.elements.filter(e => !(e.min[0] < e.max[0])).length };
          }
          const standalone = window.__ioviewer;
          const box = standalone.scene.visibleBox();
          return { paged: false, lines: !!standalone.lines.root.children.length, width: box.max.x - box.min.x };
        });
        assert.equal(geometry.paged, paged);
        if (model === mixed) {
          // The warning about the omitted lines shows that the model is mixed.
          await page.waitForFunction(() => /may be incomplete/i.test(document.querySelector('#status').textContent));
        }
        if (paged) {
          assert(geometry.triangles > 0);
          assert.equal(geometry.empty, 0, 'The paged list has elements without geometry.');
        }
        if (lines) assert(geometry.lines, 'The standalone viewer did not draw the lines.');
        else assert(Math.abs(geometry.width - (unknown ? 3 : 0.9144)) < 1e-4, `Unexpected viewer width: ${geometry.width}`);
        const tool = frame.locator(distance);
        await tool.waitFor({ state: 'attached' });
        assert.equal(await tool.isVisible(), !unknown, 'The distance tool did not match the unit availability.');
        if (unknown) {
          await page.waitForFunction(() => /length unit is unknown/i.test(document.querySelector('#status').textContent));
          // Rebuilding an already open iframe to change its language must preserve the measurement restriction.
          await page.locator('#site-language').selectOption('ru');
          const translated = await (await page.locator('#viewer[data-locale="ru"]').elementHandle()).contentFrame();
          await translated.locator(distance).waitFor({ state: 'attached', timeout });
          assert.equal(await translated.locator(distance).isVisible(), false);
        } else if (!lines) {
          await tool.click();
          const label = await frame.evaluate(width => {
            const view = window.__ioviewerMeshLod ?? window.__ioviewer;
            const point = view.controls.camera.position.clone();
            view.measure.add(point.set(0, 0, 0));
            view.measure.add(point.set(width, 0, 0));
            return view.measure.label.textContent;
          }, geometry.width);
          assert.equal(label, '0.91 m');
          if (paged) {
            await frame.evaluate(() => {
              const { manifest, selection } = window.__ioviewerMeshLod;
              selection.set([manifest.elements.findIndex(e => e.min[0] < e.max[0])]);
            });
            await frame.getByRole('heading', { name: 'Fire wall · Element', exact: true }).waitFor({ timeout });
            assert(await frame.getByRole('row', { name: 'Fire rating 2h', exact: true }).isVisible());
            assert(await frame.getByRole('row', { name: 'Finish painted', exact: true }).isVisible());
          }
        }
        if (denyOpfs) {
          assert(peak > 0, 'No reader heap measurements.');
          nwdHeap.push(peak);
          geometry.peakWasmBytes = peak;
        }
        console.log(`PASS ${basename(model)}: ${JSON.stringify(geometry)}`);
      } catch (error) {
        failures.push(new Error(basename(model), { cause: error }));
      } finally {
        await page.close();
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Navisworks viewer regressions');
    if (nwdUnused) {
      const [control, unused] = nwdHeap;
      assert(unused <= control + 64 * 1024 * 1024,
        `The unused NWD stream grew the ordinary reader heap from ${control} to ${unused} bytes.`);
    }
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
