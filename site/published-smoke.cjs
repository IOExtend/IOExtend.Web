// Checks a built or live site without any model. The Revit profiles the site ships for the downgrade have no elements,
// and only RvtIO itself can say so: the answer shows that a WebAssembly program started, got the file and read it.
const assert = require('node:assert/strict');
const { join } = require('node:path');
const { chromium } = require('playwright');

const [url] = process.argv.slice(2);
assert(url, 'Usage: node published-smoke.cjs <url>');
const profile = year => join(__dirname, 'wwwroot', 'profiles', year + '.rvt');

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.VIEWER_CHROME });
  try {
    const context = await browser.newContext({ locale: 'ru-RU' });
    const answer = async (route, input, year, output, start) => {
      const page = await context.newPage();
      await page.goto(url + '#' + route);
      // The first visit reloads once to turn on isolation.
      await page.waitForFunction(() => crossOriginIsolated && document.readyState === 'complete');
      await page.locator(input).setInputFiles(profile(year));
      await start?.(page);
      await page.locator(output).getByText('has no Partitions storage').waitFor({ timeout: 90_000 });
      console.log(route + ' answers');
    };
    await Promise.all([
      answer('viewer', '#file-input', '2026', '#status'),
      answer('export', '#operation-input', '2026', '#operation-downloads p', async page => {
        await page.locator('input[value=ifc]').check();
        await page.locator('#run-operation').click();
      }),
      answer('downgrade', '#operation-input', '2023', '#operation-downloads p', async page => {
        await page.locator('#target-version').selectOption('2022');
        await page.locator('#run-operation').click();
      }),
    ]);
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
