const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { setTimeout: delay } = require('node:timers/promises');
const { tmpdir } = require('node:os');
const { basename, join, resolve, sep } = require('node:path');
const { chromium } = require('playwright');

const [url, rvtPath, nwcPath, rfaPath] = process.argv.slice(2);
assert(url && rvtPath && nwcPath, 'Usage: node smoke.cjs <preview-url> <rvt> <nwc> [rfa]');
const partitionScratch = process.env.IOEXTEND_RVT_PARTITION_SCRATCH !== '0';
const requireThreads = process.env.IOEXTEND_REQUIRE_THREADS === '1';

async function drop(target, files) {
  await target.evaluate(items => {
    const dataTransfer = new DataTransfer();
    for (const { name, bytes } of items) {
      dataTransfer.items.add(new File([Uint8Array.from(atob(bytes), char => char.charCodeAt(0))], name));
    }
    document.body.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
  }, files);
}

(async () => {
  const parent = resolve(process.env.VIEWER_PROFILE_ROOT || tmpdir());
  const profile = await mkdtemp(join(parent, 'ioextend-smoke-'));
  let browser;
  try {
    // A regular profile exercises OPFS in the same storage mode as a normal visit to the site.
    browser = await chromium.launchPersistentContext(profile, {
      executablePath: process.env.VIEWER_CHROME || undefined,
      locale: 'ru-RU',
      args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']
    });
    const page = browser.pages()[0];
    const errors = [];
    const browserOutput = [];
    const memoryUpdates = [];
    const unexpectedRequests = [];
    const origin = new URL(url).origin;
    await page.route('**/*', async route => {
      const request = route.request();
      const requestUrl = new URL(request.url());
      if (['GET', 'HEAD'].includes(request.method()) && requestUrl.origin === origin
          && !/^\/(manifest\.json|overview\.bin|pages\/|shapes\/|elements\/)/.test(requestUrl.pathname)) {
        await route.continue();
      } else {
        unexpectedRequests.push(request.method() + ' ' + new URL(request.url()).origin);
        await route.abort();
      }
    });
    let sceneMetrics;
    let partitionRelease;
    let sharedHeapSeen = false;
    let sourceSchemaSeen = false;
    page.on('pageerror', error => errors.push(error.stack));
    page.on('console', message => {
      if (message.type() === 'error' || message.type() === 'warning') browserOutput.push(message.text());
      const text = message.text();
      if (text === 'IOExtend shared heap true') sharedHeapSeen = true;
      if (text.startsWith('IOExtend source records: ')) sourceSchemaSeen = true;
      if (text.startsWith('IOExtend memory ')) memoryUpdates.push(JSON.parse(text.slice('IOExtend memory '.length)));
      if (text.startsWith('IOExtend scene {')) sceneMetrics = JSON.parse(text.slice('IOExtend scene '.length));
      if (text.startsWith('IOExtend partitions released '))
        partitionRelease = { ...JSON.parse(text.slice('IOExtend partitions released '.length)), beforeScene: !sceneMetrics };
    });
    await page.goto(url);
    if (requireThreads)
      await page.waitForFunction(() => crossOriginIsolated);
    const status = page.locator('#status');
    const viewer = page.frameLocator('#viewer');
    const progress = page.getByRole('progressbar', { name: 'Примерный прогресс открытия модели' });
    await page.evaluate(() => {
      const meter = document.querySelector('#open-meter');
      const status = document.querySelector('#status');
      window.openingUpdates = [];
      window.stagedViewers = [];
      new MutationObserver(() => {
        window.openingUpdates.push({ value: meter.value, status: status.textContent });
      }).observe(meter, { attributeFilter: ['value'] });
      new MutationObserver(records => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (!node.matches?.('iframe.viewer-loading')) continue;
            const { visibility, opacity } = getComputedStyle(node);
            window.stagedViewers.push({ visibility, opacity, inert: node.inert });
          }
        }
      }).observe(document.querySelector('#workspace'), { childList: true });
    });

    assert(await progress.isHidden(), 'Progress is hidden before opening a file');
    await drop(page, [{ name: 'unsupported.txt', bytes: 'AQ==' }]);
    await status.getByText('Выберите файл поддерживаемого формата.').waitFor();
    await drop(page, [{ name: 'empty.rvt', bytes: '' }]);
    await status.getByText('Размер файла', { exact: false }).waitFor();
    await drop(page, [{ name: 'invalid.rvt', bytes: 'AQID' }]);
    await status.getByText('Не удалось открыть модель.', { exact: false }).waitFor({ timeout: 60000 });
    assert(await progress.isHidden(), 'Progress disappears on failure');

    const models = [['example.nwc', nwcPath]];
    if (rfaPath) {
      assert((await page.locator('#file-input').getAttribute('accept')).split(',').includes('.rfa'));
      models.push([basename(rfaPath), rfaPath]);
    }
    models.push([basename(rvtPath), rvtPath]);
    for (const [name, path] of models) {
      const revit = /\.(?:rvt|rfa)$/i.test(name);
      const started = performance.now();
      memoryUpdates.length = 0;
      sharedHeapSeen = false;
      sourceSchemaSeen = false;
      sceneMetrics = undefined;
      partitionRelease = undefined;
      await page.evaluate(() => {
        window.openingUpdates.length = window.stagedViewers.length = 0;
        performance.clearMeasures('ioextend:first-frame');
      });
      if (name.endsWith('.nwc')) {
        const bytes = (await readFile(path)).toString('base64');
        await drop(page, [{ name, bytes }]);
      } else {
        const chooser = page.waitForEvent('filechooser');
        await page.getByRole('button', { name: 'Открыть другую модель' }).click();
        await (await chooser).setFiles(path);
      }

      try {
        const loaded = page.locator('#model-name').getByText(name);
        const failed = status.getByText('Не удалось открыть модель.', { exact: false });
        await loaded.or(failed).waitFor({ timeout: 420000 });
        assert(await loaded.isVisible(), 'The browser could not open the model.');
      } catch (error) {
        throw new Error([name + ': ' + await status.textContent(), ...browserOutput].join('\n'), { cause: error });
      }

      await viewer.locator('#ioviewer-canvas').waitFor();
      const frame = await page.locator('#viewer').elementHandle().then(handle => handle.contentFrame());
      await frame.waitForFunction(() => Boolean(window.__ioviewer || window.__ioviewerMeshLod));
      const paged = await frame.evaluate(async () => {
        const view = window.__ioviewerMeshLod;
        if (!view) { await window.__ioviewer.ready; return null; }
        await view.ready;
        const { manifest } = view;
        let entry;
        for (let index = 0; index < manifest.elements.length && !entry; index++) {
          const properties = globalThis.IOVIEWER_LOAD_PROPERTIES
            ? await globalThis.IOVIEWER_LOAD_PROPERTIES(manifest.elements[index].id, new AbortController().signal) : {};
          entry = Object.values(properties).flatMap(Object.entries)
            .find(([, value]) => typeof value === 'string' && value.trim());
          if (entry) view.selection.set([index]);
        }
        return { pages: manifest.pages.length, triangles: manifest.triangles,
          hasOverview: manifest.pages.some(page => page.children.length > 0),
          elements: manifest.elements.length, entry };
      });
      assert(await progress.isHidden(), 'Progress disappears on success');
      const updates = await page.evaluate(() => window.openingUpdates);
      assert(updates.some(update => update.value > 10 && update.value < 90), 'Progress advances before completion');
      assert(updates.every((update, index) => !index || update.value >= updates[index - 1].value), 'Progress never moves backwards');
      if (name.endsWith('.rvt')) {
        assert(updates.some(update => /из \d+ проходов/.test(update.status)), 'RVT reports block passes');
        assert(updates.some(update => update.status.includes('Готовим модель к построению 3D-сцены')), 'RVT reports document preparation');
        if (partitionScratch) {
          assert(sourceSchemaSeen, 'The paged Revit reader uses the saved schema');
          for (const stage of ['Читаем записи элементов', 'Собираем свойства элементов', 'Сопоставляем имена и свойства'])
            assert(updates.some(update => update.status.includes(stage)), `RVT reports the opening stage "${stage}"`);
          assert(updates.some(update => /Собираем модель Revit · .* из .* записей/.test(update.status)), 'RVT reports model construction counts');
          assert(updates.some(update => update.status.includes('Уточняем единицы измерения и координаты')), 'RVT reports the last stage of model resolution');
          assert(updates.some(update => /Строим 3D-сцену RVT · .* из .* элементов/.test(update.status)), 'RVT reports mesh extraction counts');
        } else {
          assert(updates.some(update => /из .* МиБ/.test(update.status)), 'The compatibility reader reports parameter scan bytes');
          for (const stage of ['Читаем записи элементов', 'Восстанавливаем геометрию',
            'Собираем свойства элементов', 'Собираем модель', 'Связываем элементы и типы'])
            assert(updates.some(update => update.status.includes(stage)), `RVT reports the opening stage "${stage}"`);
        }
      }
      if (name.toLowerCase().endsWith('.rfa')) {
        const family = JSON.parse(await viewer.locator('#ioviewer-meta').textContent()).familyTypes;
        assert(family, 'The page of a family carries its types');
        if (family.types.length > 1) {
          const types = viewer.locator('select.ioviewer-family-type');
          assert.equal(await types.locator('option').count(), family.types.length, 'The panel lists every type');
          const other = family.types.findIndex((type, index) => index !== family.saved && !type.refusal);
          if (other >= 0) {
            await types.selectOption(String(other));
            await viewer.locator('.ioviewer-family-state:not([aria-busy]) p').waitFor();
            assert.equal(await viewer.locator('.ioviewer-family-state strong').count(), 0, 'The page computes another type');
          }
        }
      }
      if (name.endsWith('.rvt') && process.env.IOEXTEND_REQUIRE_PAGED === '1') {
        assert(paged?.pages > 0 && paged.triangles > 0, 'The Revit file shows local pages');
        assert.equal(paged.elements, sceneMetrics.elements, 'The page manifest includes every scene element');
        assert(paged.entry, 'The loaded element has a visible property value');
        await frame.waitForFunction(([key, value]) => {
          const panel = document.querySelector('#ioviewer-properties');
          return !panel?.hidden && [...panel.querySelectorAll('tr')].some(row =>
            row.querySelector('th')?.textContent === key && row.querySelector('td')?.textContent === value);
        }, paged.entry);
        await frame.waitForFunction(() => {
          const { draws, triangles } = window.__ioviewerMeshLod.stats();
          return draws > 0 && triangles > 0;
        });
        const number = new Intl.NumberFormat('ru-RU');
        const triangleCount = number.format(paged.triangles);
        assert(updates.some(update => update.status.includes(
          `Собираем страницы · ${triangleCount} из ${triangleCount} треугольников`)), 'Revit reports all triangles written to pages');
        if (paged.hasOverview)
          assert(updates.some(update => /Готовим обзор · уровень \d+ · .* из .* страниц/.test(update.status)), 'Revit reports overview progress');
        await page.waitForFunction(() => !document.querySelector('#status').textContent.includes('загружаем свойства элементов'));
        assert(updates.some(update => /Открываем просмотр · .* страниц/.test(update.status)), 'Revit reports the number of pages');
        assert.deepEqual(await page.evaluate(() => window.stagedViewers), [
          { visibility: 'visible', opacity: '0.001', inert: true }
        ], 'The sandboxed renderer can draw while the model is opening');
        assert.equal(await page.locator('#viewer').evaluate(node => node.inert), false,
          'The viewer accepts interactions after the first frame');
      }
      const instances = paged ? sceneMetrics?.instances
        : await viewer.locator('#ioviewer-meta').textContent().then(text => JSON.parse(text).instances.count);
      assert(instances > 0, 'Viewer has no instances');
      assert(memoryUpdates.some(update => update.totalInputBytes > 0), 'Viewer reads the source file by range');
      if (requireThreads)
        assert(sharedHeapSeen, 'Viewer opens the model with shared WebAssembly memory');
      const windowBytes = (revit ? 4096 : 64) * 1024;
      assert.equal(Math.max(...memoryUpdates.map(update => update.maxWindowBytes)),
        Math.min(windowBytes, memoryUpdates[0].fileBytes), 'The reader uses bounded input windows');
      if (paged && revit && partitionScratch) {
        assert(partitionRelease?.partitionBytes > 0, 'The Revit partition scratch was released');
        assert(partitionRelease.beforeScene, 'Partition scratch is released before the scene is ready');
      }
      assert(await viewer.locator('#ioviewer-message').isHidden(), 'Viewer reported a WebGL or model error');
      const firstFrame = await page.evaluate(() => performance.getEntriesByName('ioextend:first-frame').at(-1)?.duration);
      assert(firstFrame > 0, 'The renderer acknowledged its first frame');
      console.log(name + ': ' + instances + ' mesh instances in ' + Math.round(performance.now() - started) + ' ms'
        + ', first frame in ' + Math.round(firstFrame) + ' ms'
        + (paged ? ', ' + paged.pages + ' pages, ' + paged.triangles + ' triangles' : ''));
    }

    const loadedViewer = await page.locator('#viewer').elementHandle();
    for (const tab of ['Экспорт', 'Версия Revit']) {
      await page.getByRole('link', { name: tab }).click();
      await page.getByRole('link', { name: tab }).and(page.locator('[aria-current=page]')).waitFor();
      assert.equal(await page.locator('#operation-file').textContent(), basename(rvtPath));
      assert(await page.locator('#viewer').isHidden());
      assert(await loadedViewer.evaluate(node => node === document.getElementById('viewer')));
    }
    await page.getByRole('link', { name: 'Просмотр' }).click();
    await page.locator('#model-name').getByText(basename(rvtPath), { exact: true }).waitFor();
    assert(await loadedViewer.evaluate(node => node === document.getElementById('viewer')));
    const loadedFrame = await loadedViewer.contentFrame();
    await drop(loadedFrame, [{ name: 'unsupported.txt', bytes: 'AQ==' }]);
    await status.getByText('Выберите файл поддерживаемого формата.').waitFor();
    const bytes = (await readFile(nwcPath)).toString('base64');
    await drop(loadedFrame, [{ name: 'replacement.nwc', bytes }]);
    await page.locator('#model-name').getByText('replacement.nwc').waitFor({ timeout: 60000 });
    await viewer.locator('#ioviewer-canvas').waitFor();

    const scratchCount = async () => {
      const directory = await navigator.storage.getDirectory();
      let count = 0;
      for await (const name of directory.keys()) if (name.startsWith('ioviewer-')) count++;
      return count;
    };
    const waitForScratchCount = async expected => {
      const deadline = performance.now() + 30000;
      let count = await page.evaluate(scratchCount);
      while (count !== expected && performance.now() < deadline) {
        await delay(100);
        count = await page.evaluate(scratchCount);
      }
      assert.equal(count, expected, await status.textContent());
    };
    await waitForScratchCount(0);
    const viewerBox = () => page.locator('#viewer').boundingBox();
    const settledBox = await viewerBox();
    await page.locator('#file-input').setInputFiles(rvtPath);
    await progress.waitFor();
    assert.deepEqual(await viewerBox(), settledBox, 'Opening progress does not take space from the viewer');
    assert.equal(settledBox.y + settledBox.height, page.viewportSize().height, 'The viewer reaches the bottom of the window');
    await waitForScratchCount(1);
    await page.waitForFunction(() => {
      const elapsed = document.querySelector('#open-elapsed').textContent;
      return elapsed.startsWith('Прошло ') && elapsed !== 'Прошло 0:00';
    });
    await page.getByRole('button', { name: 'Отменить' }).click();
    await status.getByText('Открытие модели отменено.').waitFor();
    await waitForScratchCount(0);
    assert(await progress.isHidden(), 'Progress disappears on cancellation');
    await page.locator('#model-name').getByText('replacement.nwc').waitFor();

    await page.evaluate(() => {
      const original = FileSystemDirectoryHandle.prototype.getDirectoryHandle;
      const gate = new Promise(resolve => { window.resumeScratchCreation = resolve; });
      FileSystemDirectoryHandle.prototype.getDirectoryHandle = async function (name, options) {
        if (!name.startsWith('ioviewer-')) return original.call(this, name, options);
        window.scratchCreationPending = true;
        await gate;
        try {
          return await original.call(this, name, options);
        } finally {
          FileSystemDirectoryHandle.prototype.getDirectoryHandle = original;
          window.scratchCreationFinished = true;
        }
      };
    });
    await page.locator('#file-input').setInputFiles(rvtPath);
    await page.waitForFunction(() => window.scratchCreationPending === true);
    await page.getByRole('button', { name: 'Отменить' }).click();
    await page.evaluate(() => window.resumeScratchCreation());
    await page.waitForFunction(() => window.scratchCreationFinished === true);
    await waitForScratchCount(0);
    await page.locator('#model-name').getByText('replacement.nwc').waitFor();

    // The reader keeps small models in memory, so the second case also takes its buffer away.
    for (const buffered of [true, false]) {
      await page.route('**/reader.js', async route => {
        const response = await route.fetch();
        const noSpace = `FileSystemSyncAccessHandle.prototype.write = function () {
          throw new DOMException('No space available for this operation', 'QuotaExceededError');
        };\n`;
        const reader = await response.text();
        const budget = '{ available: scratchCacheBytes }';
        assert(reader.includes(budget), 'The reader has a scratch buffer');
        await route.fulfill({ response, body: noSpace + (buffered ? reader : reader.replace(budget, 'null')) });
      });
      await page.locator('#file-input').setInputFiles(rvtPath);
      if (buffered) {
        await status.getByText('свойства элементов загрузить не удалось', { exact: false }).waitFor({ timeout: 60000 });
        await page.locator('#model-name').getByText(basename(rvtPath), { exact: true }).waitFor();
        await page.locator('#file-input').setInputFiles({ name: 'replacement.nwc', mimeType: '', buffer: await readFile(nwcPath) });
        await page.locator('#model-name').getByText('replacement.nwc').waitFor();
      } else await status.getByText('Не хватило места для временных данных модели.', { exact: false }).waitFor({ timeout: 60000 });
      await waitForScratchCount(0);
      await page.locator('#model-name').getByText('replacement.nwc').waitFor();
      await page.unroute('**/reader.js');
    }

    const runtimeLoader = /\/_framework\/(?:[0-9a-f]{24}\/dotnet|dotnet(?:\.[0-9a-f]{24})?)\.js$/;
    await page.route(runtimeLoader, route => route.fulfill({
      contentType: 'text/javascript',
      body: `
        export const dotnet = {
          withEnvironmentVariable() { return this; },
          withRuntimeOptions() { return this; },
          async create() {
            console.error('[MONO] /runtime/src/mono/mono/eglib/gmem.c:123 <disabled>');
            throw new Error('Program terminated with exit(1)');
          },
        };`,
    }));
    await page.locator('#file-input').setInputFiles(rvtPath);
    await status.getByText('Браузеру не хватило памяти для обработки модели.', { exact: false }).waitFor();
    await waitForScratchCount(0);
    await page.locator('#model-name').getByText('replacement.nwc').waitFor();
    await page.unroute(runtimeLoader);

    const holdingTab = await browser.newPage();
    try {
      await holdingTab.goto(url);
      const active = await holdingTab.evaluate(async () => {
        const root = await navigator.storage.getDirectory();
        const name = 'ioviewer-open-' + crypto.randomUUID() + '.tmp';
        await new Promise(resolve => {
          navigator.locks.request(name, () => new Promise(release => {
            window.releaseScratchForTest = release;
            resolve();
          }));
        });
        await root.getDirectoryHandle(name, { create: true });
        await root.getDirectoryHandle('ioviewer-open-' + crypto.randomUUID() + '.tmp', { create: true });
        return name;
      });
      await page.reload();
      await waitForScratchCount(1);
      assert(await page.evaluate(async name => {
        const root = await navigator.storage.getDirectory();
        return Boolean(await root.getDirectoryHandle(name));
      }, active), 'A live tab retains its model pages');
      await holdingTab.evaluate(() => window.releaseScratchForTest());
      await page.reload();
      await waitForScratchCount(0);
    } finally {
      await holdingTab.close();
    }

    // The portrait staged viewer has the final height before its first frame, so the initial camera fit frames the model.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => {
      window.portraitStagedBox = undefined;
      const observer = new MutationObserver(records => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (!node.matches?.('iframe.viewer-loading')) continue;
            const { x, y, width, height } = node.getBoundingClientRect();
            window.portraitStagedBox = { x, y, width, height };
            observer.disconnect();
          }
        }
      });
      observer.observe(document.querySelector('#workspace'), { childList: true });
    });
    await page.locator('#file-input').setInputFiles(rvtPath);
    await page.locator('#model-name').getByText(basename(rvtPath), { exact: true }).waitFor({ timeout: 420000 });
    await viewer.locator('#ioviewer-canvas').waitFor();
    const portraitFrame = await page.locator('#viewer').elementHandle().then(handle => handle.contentFrame());
    await portraitFrame.waitForFunction(() => Boolean(window.__ioviewer || window.__ioviewerMeshLod));
    const portraitBox = await page.locator('#viewer').boundingBox();
    const stagedBox = await page.evaluate(() => window.portraitStagedBox);
    assert(stagedBox, 'The portrait opening staged a viewer frame');
    assert.deepEqual(stagedBox, portraitBox, 'The staged viewer has the final portrait size before the first frame');
    const framing = await portraitFrame.evaluate(async () => {
      const view = window.__ioviewerMeshLod;
      if (!view) return null;
      await view.ready;
      const { camera } = view.controls;
      camera.updateMatrixWorld();
      const box = view.manifest.focus ?? view.manifest;
      const projected = [];
      for (const x of [box.min[0], box.max[0]])
        for (const y of [box.min[1], box.max[1]])
          for (const z of [box.min[2], box.max[2]]) {
            const point = camera.position.clone().set(x, y, z).project(camera);
            projected.push([point.x, point.y]);
          }
      return { extent: Math.max(...projected.flatMap(([x, y]) => [Math.abs(x), Math.abs(y)])) };
    });
    assert(!framing || framing.extent <= 1.01,
      `The initial portrait framing keeps the model inside the viewport (${framing?.extent})`);

    const assertStatusCard = async label => {
      const buttonBoxes = async selector => Promise.all((await viewer.locator(selector).all())
        .map(button => button.boundingBox()));
      const [rail, toolbar] = await Promise.all([
        buttonBoxes('.ioviewer-rail-button:visible'),
        buttonBoxes('.ioviewer-toolbar .ioviewer-tool:visible'),
      ]);
      assert(rail.length, `${label}: the viewer shows its tool rail`);
      assert(toolbar.length, `${label}: the viewer shows its bottom toolbar`);
      const layout = await page.evaluate(({ rail, toolbar }) => {
        const workspace = document.querySelector('#workspace').getBoundingClientRect();
        const header = document.querySelector('.site-header').getBoundingClientRect();
        const bar = document.querySelector('#status-bar').getBoundingClientRect();
        const cancel = document.querySelector('#cancel');
        const button = cancel.hidden ? document.querySelector('#dismiss-status') : cancel;
        const action = button.getBoundingClientRect();
        const navReachable = [...document.querySelectorAll('.tools-nav a')].every(link => {
          const rect = link.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
          return rect.bottom <= header.bottom && Boolean(hit?.closest('.tools-nav'));
        });
        const clearOfStatus = buttons => buttons.every(box => box &&
          !document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.closest('#status-bar'));
        const progress = document.querySelector('#open-progress');
        const progressFits = progress.hidden
          || document.querySelector('#open-meter').getBoundingClientRect().width >= 40
          && [...progress.children].every(node => {
            const rect = node.getBoundingClientRect();
            return rect.right <= action.left || rect.left >= action.right
              || rect.bottom <= action.top || rect.top >= action.bottom;
          });
        return {
          bar: { top: bar.top, bottom: bar.bottom, left: bar.left, right: bar.right },
          workspace: { top: workspace.top, bottom: workspace.bottom },
          action: { top: action.top, bottom: action.bottom, width: action.width, height: action.height },
          viewport: { width: innerWidth, height: innerHeight },
          navReachable,
          railReachable: clearOfStatus(rail),
          toolbarReachable: clearOfStatus(toolbar),
          progressFits,
        };
      }, { rail, toolbar });
      assert(layout.bar.top >= layout.workspace.top && layout.bar.bottom <= layout.workspace.bottom,
        `${label}: the status card stays inside the workspace`);
      assert(layout.bar.left >= 0 && layout.bar.right <= layout.viewport.width,
        `${label}: the status card stays inside the window`);
      assert(layout.action.width > 0 && layout.action.height > 0
        && layout.action.top >= layout.workspace.top && layout.action.bottom <= layout.workspace.bottom,
        `${label}: the status action stays inside the workspace`);
      assert(layout.navReachable, `${label}: the site navigation stays reachable`);
      assert(layout.railReachable, `${label}: the viewer tool rail stays reachable`);
      assert(layout.toolbarReachable, `${label}: the viewer bottom toolbar stays reachable`);
      assert(layout.progressFits, `${label}: the progress meter stays visible and clear of the status action`);
    };

    for (const [width, height] of [[320, 320], [320, 481], [620, 480], [1366, 480]]) {
      await page.setViewportSize({ width, height });
      await page.locator('#file-input').setInputFiles(rvtPath);
      await progress.waitFor();
      await page.getByRole('button', { name: 'Отменить' }).waitFor();
      await assertStatusCard(`Starting a replacement at ${width}x${height}`);
      await page.getByRole('button', { name: 'Отменить' }).click();
      await status.getByText('Открытие модели отменено.').waitFor();
    }

    for (const [width, height] of [[320, 256], [1366, 480]]) {
      await page.setViewportSize({ width, height });
      await drop(portraitFrame, [{ name: 'unsupported.txt', bytes: 'AQ==' }]);
      await status.getByText('Выберите файл поддерживаемого формата.').waitFor();
      await assertStatusCard(`A status message at ${width}x${height}`);
    }

    assert.deepEqual(errors, []);
    assert.deepEqual(unexpectedRequests, []);
    console.log('Browser smoke passed: drag and drop, progress, cancellation and scratch cleanup, invalid inputs, WebGL and no external requests.');
  } finally {
    await browser?.close();
    if (resolve(profile).startsWith(parent + sep + 'ioextend-smoke-'))
      await rm(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
