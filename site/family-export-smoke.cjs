// Opens the HTML that the export writes for a family whose saved type shows nothing, and chooses another type.
// The test SceneFilesTests writes the page to the path in IOEXTEND_FAMILY_HTML.
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');

const [html] = process.argv.slice(2);
assert(html, 'Usage: node family-export-smoke.cjs <family.html>');

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.VIEWER_CHROME });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => message.type() === 'error' && errors.push(message.text()));
    await page.goto(pathToFileURL(resolve(html)).href);
    await page.evaluate(() => window.__ioviewer.ready);
    const empty = () => page.evaluate(() => window.__ioviewer.scene.visibleBox().isEmpty());
    assert.equal(await empty(), true, 'The saved type shows nothing.');
    await page.locator('.ioviewer-side-panel[data-panel="familyType"] select').selectOption('1');
    await page.waitForFunction(() => !window.__ioviewer.scene.visibleBox().isEmpty(), null, { timeout: 30_000 });
    assert.deepEqual(errors, []);
    console.log('The family page opens, and another type shows its geometry.');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
