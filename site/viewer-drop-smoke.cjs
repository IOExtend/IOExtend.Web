const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { readFile } = require('node:fs/promises');
const { extname, resolve, sep } = require('node:path');
const { chromium } = require('playwright');

(async () => {
  const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript' };
  const root = resolve(__dirname, 'wwwroot');
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    const name = path === '/' ? 'index.html' : path.slice(1);
    try {
      const filename = resolve(root, name);
      assert(filename.startsWith(root + sep));
      const bytes = name === 'reader-profile.js' ? 'export const threaded = false;' : await readFile(filename);
      response.writeHead(200, { 'Content-Type': types[extname(name)] ?? 'application/octet-stream' });
      response.end(bytes);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const browser = await chromium.launch({ executablePath: process.env.VIEWER_CHROME });
    try {
      const page = await browser.newPage({ locale: 'en-US', serviceWorkers: 'block' });
      await page.route('**/reader.js', route => route.fulfill({ contentType: 'text/javascript', body: `
        self.onmessage = () => self.postMessage({ progress: { percent: 25, key: 'view.checkBytes', completed: 1 } });
      ` }));
      await page.goto(`http://127.0.0.1:${server.address().port}/`);
      const input = page.locator('#file-input');
      const cancel = page.locator('#cancel');
      const status = page.locator('#status');
      const open = async () => {
        await input.setInputFiles({ name: 'model.nwc', mimeType: 'application/octet-stream', buffer: Buffer.from([1]) });
        await page.waitForFunction(() => document.querySelector('#open-meter').value >= 25, null, { timeout: 10000 });
        await cancel.waitFor();
        return status.textContent();
      };
      const progress = await open();
      const listed = await page.evaluate(async () => {
        let listed = false;
        const event = new Event('drop', { cancelable: true });
        event.dataTransfer = { types: ['Files'], files: [new File(['data'], 'second.obj')], items: [{
          kind: 'file', webkitGetAsEntry() { listed = true; return null; },
        }] };
        window.dispatchEvent(event);
        await new Promise(resolve => setTimeout(resolve, 0));
        return listed;
      });
      assert.equal(await status.textContent(), progress, 'A second drop leaves the progress message alone');
      assert(await cancel.isVisible(), 'The active reader can still be canceled');
      assert.equal(listed, false, 'A locked drop does not start listing files');
      await cancel.click();

      await page.evaluate(() => {
        const event = new Event('drop', { cancelable: true });
        event.dataTransfer = { types: ['Files'], files: [], items: [{ kind: 'file', webkitGetAsEntry: () => ({
          isDirectory: true,
          createReader: () => ({ readEntries(_resolve, reject) {
            window.failDrop = () => reject(new Error('Late folder error'));
          } }),
        }) }] };
        window.dispatchEvent(event);
      });
      const nextProgress = await open();
      await page.evaluate(async () => {
        window.failDrop();
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      assert.equal(await status.textContent(), nextProgress, 'A late folder error does not replace progress');
      assert(await cancel.isVisible());
      await cancel.click();
      console.log('Locked drops and stale folder results leave reader progress and Cancel available.');
    } finally {
      await browser.close();
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
