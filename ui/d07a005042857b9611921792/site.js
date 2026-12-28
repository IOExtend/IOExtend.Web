import { formatNumber, lang, localize, message, setupLanguage, t } from './i18n.js';
import { extensionOf, isRevit } from './formats.js';
import { isModelSelectionLocked, selectModelFile, sourceGeometryWorkers } from './operations.js';
import * as readerProfile from './reader-profile.js';
import { cleanAbandonedScratch, createScratch, disposeScratch } from './scratch-directory.js';

const { fallbackReader, fastReader, threaded } = readerProfile;

const app = document.querySelector('#app');
const workspace = document.querySelector('#workspace');
const dropArea = document.querySelector('#drop-area');
const input = document.querySelector('#file-input');
const openButton = document.querySelector('#open-file');
const replaceButton = document.querySelector('#replace-file');
const cancelButton = document.querySelector('#cancel');
const dismissButton = document.querySelector('#dismiss-status');
const status = document.querySelector('#status');
const openingProgress = document.querySelector('#open-progress');
const openingMeter = document.querySelector('#open-meter');
const percentLabel = document.querySelector('#open-percent');
const elapsedLabel = document.querySelector('#open-elapsed');
const modelBar = document.querySelector('#model-bar');
const modelName = document.querySelector('#model-name');
let viewer = document.querySelector('#viewer');
const readerStartupTimeout = 60_000;
const fastOpenIdleTimeout = 25_000;
const fastReaderMaxBytes = 50 * 1024 * 1024;
const earlyGeometryEnabled = readerProfile.earlyGeometry === true &&
  new URLSearchParams(location.search).get('early-rvt') !== '0';
const fastReaderSupported = fastReader && navigator.deviceMemory >= 8 && navigator.hardwareConcurrency >= 5;
const useViewerIsolation = threaded || fastReaderSupported || readerProfile.recordWorkers === true ||
  sourceGeometryWorkers > 0 && readerProfile.parallelSourceGeometry === true;

function canPreview(file) {
  return isRevit(file.name) || extensionOf(file.name) === '.nwc';
}

function canUseFastReader(file) {
  return fastReaderSupported && /\.rvt$/i.test(file.name) && file.size <= fastReaderMaxBytes &&
    crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined';
}

let opening;
let pendingFile;
let displayedScratch;
let displayedFiles;
let elapsedTimer;
let modelUrl;
let dragDepth = 0;
let statusText;
let readerPath = './reader.js';
let stopIsolationReload;

if (useViewerIsolation && !crossOriginIsolated && navigator.serviceWorker && !navigator.serviceWorker.controller) {
  const reload = () => location.reload();
  stopIsolationReload = () => navigator.serviceWorker.removeEventListener('controllerchange', reload);
  navigator.serviceWorker.addEventListener('controllerchange', reload, { once: true });
  navigator.serviceWorker.register(new URL('../../thread-isolation.js', import.meta.url)).catch(error => {
    stopIsolationReload();
    console.warn('Could not enable viewer isolation.', error);
  });
}

function showStatus(text, error = false) {
  statusText = typeof text === 'function' ? text : () => localize(text);
  status.textContent = statusText();
  status.toggleAttribute('data-error', error);
  // On a short window the message sits below the fold, once the opening layout is gone.
  if (error) requestAnimationFrame(() => status.parentElement.parentElement.scrollIntoView({ block: 'nearest' }));
}

function startOpeningProgress() {
  const started = performance.now();
  const updateElapsed = () => {
    const seconds = Math.floor((performance.now() - started) / 1000);
    elapsedLabel.textContent = t('elapsed', { elapsed: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` });
  };

  updateElapsed();
  openingMeter.value = 0;
  workspace.style.setProperty('--opened', '0%');
  percentLabel.textContent = '≈ 0%';
  openingProgress.hidden = false;
  elapsedTimer = setInterval(updateElapsed, 1000);
  opening.updateElapsed = updateElapsed;
}

function finish(open) {
  if (opening !== open) return;
  opening = undefined;
  updateOpenButtons();
  cancelButton.hidden = true;
  clearInterval(elapsedTimer);
  openingProgress.hidden = true;
  syncViewerLanguage();
}

function updateOpenButtons() {
  openButton.disabled = replaceButton.disabled = Boolean(opening) || isModelSelectionLocked();
}

function showProgress(open, { percent, key, completed, total, level, label }) {
  if (opening !== open) return;
  openingMeter.value = Math.max(openingMeter.value, percent);
  workspace.style.setProperty('--opened', `${openingMeter.value}%`);
  percentLabel.textContent = `≈ ${openingMeter.value}%`;
  const earlyVisible = open.preview?.visible;
  showStatus(() => {
    const options = { maximumFractionDigits: 1 };
    const values = {
      completed: formatNumber(completed ?? 0, options),
      total: formatNumber(total ?? 0, options),
      level: formatNumber(level ?? 0),
    };
    const withCount = total > 0 && ['view.decodeFound', 'view.wallGeometry', 'view.decodeGeometry'].includes(key);
    return [earlyVisible && t('view.earlyGeometry'), open.recovering && t('view.fallback'), key ? t(key, values) : label,
      withCount && t('count', values), open.file.name].filter(Boolean).join(' · ');
  });
}

function runWorker(open, path, data, startupTimeout, idleTimeout) {
  const { signal } = open.controller;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const failed = (error = new Error()) => Object.assign(error, {
      localized: message('workerFailed'), retryable: true,
    });
    let worker;
    try { worker = new Worker(new URL(path, import.meta.url), { type: 'module' }); }
    catch (error) { reject(failed(error)); return; }
    function settle(callback, value, keepWorker = false) {
      clearTimeout(startup);
      clearTimeout(inactivity);
      signal.removeEventListener('abort', abort);
      worker.onmessage = worker.onmessageerror = worker.onerror = null;
      if (!keepWorker) worker.terminate();
      callback(value);
    }
    const abort = () => settle(reject, signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    worker.onerror = worker.onmessageerror = event => {
      event.preventDefault();
      settle(reject, failed());
    };
    let lastProgress;
    worker.onmessage = ({ data: result }) => {
      const progress = result?.progress;
      if (progress) {
        if (progress.key === 'view.check') clearTimeout(startup);
        if (idleTimeout && (!lastProgress || progress.percent > lastProgress.percent ||
            (progress.percent === lastProgress.percent && progress.key === lastProgress.key &&
              progress.completed > (lastProgress.completed ?? 0)))) {
          lastProgress = progress;
          clearTimeout(inactivity);
          inactivity = setTimeout(timedOut, idleTimeout);
        }
        showProgress(open, progress);
        return;
      }
      if (result?.earlyHtml) {
        void showEarlyGeometry(open, result.earlyHtml);
        return;
      }
      if (result?.error || result?.localized)
        settle(reject, Object.assign(new Error(result.error), {
          localized: result.localized, retryable: result.retryable, restartStrict: result.restartStrict,
        }));
      else if (result?.html || result?.files) settle(resolve, result);
      else if (result?.triangles) {
        // The model can be shown. The worker goes on with the properties of its elements.
        settle(resolve, result, true);
        followProperties(open, worker);
      }
    };
    const timedOut = () => settle(reject, failed());
    const startup = startupTimeout && setTimeout(timedOut, startupTimeout);
    let inactivity = idleTimeout && setTimeout(timedOut, idleTimeout);
    try { worker.postMessage(data, data.cluster?.blocks ?? []); }
    catch (error) { settle(reject, error); }
  });
}

let strictReader = false;
function followProperties({ scratch, started }, worker) {
  scratch.reader = worker;
  scratch.properties = new Promise((resolve, reject) => {
    function finish(callback, value) {
      worker.terminate();
      scratch.reader = undefined;
      scratch.directory.removeEntry('triangles').catch(error => console.debug('IOExtend scratch', error.message));
      callback(value);
    }
    worker.onerror = worker.onmessageerror = event => {
      event.preventDefault();
      finish(reject, new Error('The reader stopped before the properties were complete.'));
    };
    worker.onmessage = async ({ data }) => {
      if (data?.progress) return;
      // The message asks to open the file again, and the relaxed collector would run out of memory again.
      if (data?.restartStrict) strictReader = true;
      try {
        if (!data?.properties) throw new Error(data?.error ?? data?.localized?.key);
        const handle = await scratch.directory.getFileHandle('properties');
        finish(resolve, { file: await handle.getFile(), index: data.properties });
        performance.measure('ioextend:properties', { start: started });
      } catch (error) { finish(reject, error); }
    };
  });
  scratch.properties.catch(() => {});
}

async function prepareScratch(open) {
  if (!isRevit(open.file.name)) return;
  open.scratch = await createScratch('ioviewer-open', open.controller.signal);
  return open.scratch?.directory;
}

function setViewerSource(frame, source) {
  const url = new URL(source);
  url.hash = new URLSearchParams({ ioextendLang: lang });
  frame.dataset.locale = lang;
  frame.src = url;
}

const pagedViewerUrl = new URL('./paged-viewer.html', import.meta.url);

function syncViewerLanguage() {
  if (opening || workspace.hidden || viewer.hidden || viewer.dataset.locale === lang) return;
  const frame = viewer.cloneNode(false);
  setViewerSource(frame, modelUrl ?? pagedViewerUrl);
  viewer.replaceWith(frame);
  viewer = frame;
}

function stageFrame(open, files, deadline) {
  const { signal } = open.controller;
  signal.throwIfAborted();
  const frame = viewer.cloneNode(false);
  frame.removeAttribute('id');
  frame.hidden = false;
  frame.inert = true;
  frame.classList.add('viewer-loading');
  setViewerSource(frame, open.url ?? pagedViewerUrl);
  open.frame = frame;
  return new Promise((resolve, reject) => {
    function settle(callback, value) {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      frame.onerror = null;
      window.removeEventListener('message', receive);
      callback(value);
    }
    const abort = () => settle(reject, signal.reason);
    function receive(event) {
      if (event.source !== frame.contentWindow || event.origin !== 'null') return;
      switch (event.data?.type) {
        case 'ioviewer-page-request':
          if (files) frame.contentWindow.postMessage({ type: 'ioviewer-pages', files }, '*');
          break;
        case 'ioviewer-page-ready':
          settle(resolve, frame);
          break;
        case 'ioviewer-page-error':
          settle(reject, new Error(event.data.error));
          break;
      }
    }
    signal.addEventListener('abort', abort, { once: true });
    const failed = detail => settle(reject, Object.assign(new Error(detail), { localized: message('view.pageFailed') }));
    frame.onerror = () => failed('Viewer iframe failed to load.');
    const timer = deadline && setTimeout(() => failed('Viewer iframe did not report readiness.'), deadline);
    window.addEventListener('message', receive);
    viewer.after(frame);
  });
}

async function showEarlyGeometry(open, html) {
  if (opening !== open || open.preview || !viewer.hidden || open.frame) return;
  const preview = { controller: new AbortController(), url: URL.createObjectURL(html) };
  open.preview = preview;
  try {
    const frame = await stageFrame(preview, undefined, 15_000);
    if (opening !== open || open.preview !== preview || open.frame) {
      if (open.preview === preview) dismissEarlyGeometry(open);
      return;
    }
    preview.visible = true;
    frame.classList.remove('viewer-loading');
    frame.inert = false;
    dropArea.hidden = true;
    const previous = statusText;
    showStatus(() => [t('view.earlyGeometry'), previous?.()].filter(Boolean).join(' · '));
    performance.measure('ioextend:preview-first-frame', { start: open.started });
  } catch (error) {
    if (!preview.controller.signal.aborted) console.debug('IOExtend preliminary viewer:', error.message);
    if (open.preview === preview) dismissEarlyGeometry(open);
  }
}

function dismissEarlyGeometry(open) {
  const preview = open.preview;
  if (!preview) return;
  open.preview = undefined;
  preview.controller.abort();
  preview.frame?.remove();
  URL.revokeObjectURL(preview.url);
  if (preview.visible && viewer.hidden && (!opening || opening === open)) dropArea.hidden = false;
}

function selectViewerFile(file) {
  if (!(file instanceof File) || opening || isModelSelectionLocked()) return;
  if (!canPreview(file)) {
    showStatus(message('chooseRvtNwc'), true);
    return;
  }

  if (file.size === 0) {
    showStatus(message('emptyFile'), true);
    return;
  }
  selectModelFile(file);
}

async function openFile(file) {
  const started = performance.now();
  if (!canPreview(file)) {
    viewer.hidden = modelBar.hidden = true;
    dropArea.hidden = false;
    viewer.removeAttribute('src');
    if (modelUrl) URL.revokeObjectURL(modelUrl);
    disposeScratch(displayedScratch);
    modelUrl = displayedScratch = displayedFiles = undefined;
    showStatus(() => `${file.name} · ${t('chooseRvtNwc')}`);
    return;
  }
  if (threaded && (!crossOriginIsolated || typeof SharedArrayBuffer === 'undefined')) {
    if (!fallbackReader) {
      showStatus(message('workerFailed'), true);
      return;
    }
    readerPath = fallbackReader;
  }
  const open = { file, started, controller: new AbortController() };
  opening = open;
  showStatus(message('loadKernel'));
  updateOpenButtons();
  cancelButton.hidden = false;
  startOpeningProgress();

  try {
    let scratchDirectory, result, frame;
    if (canUseFastReader(file)) {
      try {
        const fastResult = await runWorker(open, fastReader, { file }, readerStartupTimeout, fastOpenIdleTimeout);
        if (!fastResult.html || fastResult.errors) throw new Error('Fast reader did not produce a complete view.');
        open.url = URL.createObjectURL(fastResult.html);
        frame = await stageFrame(open, undefined, fastOpenIdleTimeout);
        result = fastResult;
      } catch (error) {
        open.controller.signal.throwIfAborted();
        open.frame?.remove();
        if (open.url) URL.revokeObjectURL(open.url);
        open.frame = open.url = undefined;
        console.debug('IOExtend fast reader fallback', error.message || error.localized);
        openingMeter.value = 0;
        showProgress(open, { percent: 0, key: 'loadKernel' });
      }
    }
    if (!result) {
      // The reader of the shown model may still write its properties, and two readers need twice the memory.
      const { signal } = open.controller;
      await Promise.race([
        displayedScratch?.properties?.catch(() => {}),
        new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })),
      ]);
      signal.throwIfAborted();
      scratchDirectory = await prepareScratch(open);
      const earlyPreview = earlyGeometryEnabled && /\.rvt$/i.test(file.name);
      const readerData = relaxedGc => ({
        file, scratchDirectory, earlyPreview, relaxedGc,
        sourceGeometryWorkers: readerPath === './reader.js' ? sourceGeometryWorkers : 0,
      });
      try {
        try {
          result = await runWorker(open, readerPath, readerData(readerPath === './reader.js' && !strictReader), readerStartupTimeout);
        } catch (error) {
          open.controller.signal.throwIfAborted();
          if (!error.restartStrict) throw error;
          // The collector ran with relaxed parameters and the model is too large for them: read it again, strictly.
          dismissEarlyGeometry(open);
          openingMeter.value = 0;
          showProgress(open, { percent: 0, key: 'loadKernel' });
          await disposeScratch(open.scratch);
          open.scratch = undefined;
          open.controller.signal.throwIfAborted();
          scratchDirectory = await prepareScratch(open);
          result = await runWorker(open, readerPath, readerData(false), readerStartupTimeout);
        }
      } catch (error) {
        open.controller.signal.throwIfAborted();
        if (!fallbackReader || readerPath === fallbackReader || !error.retryable) throw error;
        dismissEarlyGeometry(open);
        readerPath = fallbackReader;
        open.recovering = true;
        openingMeter.value = 0;
        showProgress(open, { percent: 0, key: 'loadKernel' });
        await disposeScratch(open.scratch);
        open.scratch = undefined;
        open.controller.signal.throwIfAborted();
        scratchDirectory = await prepareScratch(open);
        result = await runWorker(open, readerPath, { file, scratchDirectory, earlyPreview }, readerStartupTimeout);
      }
    }
    let pagesFiles;
    if (result.triangles) {
      showProgress(open, { percent: 97, key: 'view.preparePages', completed: result.triangles });
      const { files, pages, html } = await runWorker(open, './mesh-pages-worker.js', {
        scratchDirectory, triangles: result.triangles, cluster: result.cluster,
        inlineViewer: useViewerIsolation && Boolean(navigator.serviceWorker?.controller),
      });
      showProgress(open, { percent: 99, key: 'view.openPages', completed: pages });
      pagesFiles = files;
      if (html) open.url = URL.createObjectURL(html);
    } else if (!frame) {
      open.url = URL.createObjectURL(result.html);
    }
    frame ??= await stageFrame(open, pagesFiles);
    open.controller.signal.throwIfAborted();

    const oldScratch = displayedScratch;
    const oldUrl = modelUrl;
    viewer.remove();
    viewer = frame;
    viewer.id = 'viewer';
    viewer.classList.remove('viewer-loading');
    viewer.inert = false;
    displayedScratch = pagesFiles ? open.scratch : undefined;
    if (pagesFiles) open.scratch = undefined;
    displayedFiles = pagesFiles;
    open.frame = undefined;
    modelUrl = open.url;
    open.url = undefined;
    if (oldUrl) URL.revokeObjectURL(oldUrl);
    disposeScratch(oldScratch);
    viewer.hidden = modelBar.hidden = false;
    dropArea.hidden = true;
    modelName.textContent = modelName.title = file.name;
    performance.measure('ioextend:first-frame', { start: started });

    function showResult() {
      if (result.errors) showStatus(message('view.readErrors'), true);
      else if (result.warnings) showStatus(message('view.readWarnings'));
      else showStatus('');
    }
    const scratch = displayedScratch;
    if (scratch?.properties) {
      showStatus(message('view.loadProperties'));
      const pending = statusText;
      const shown = () => displayedScratch === scratch && statusText === pending;
      scratch.properties.then(() => { if (shown()) showResult(); }, error => {
        console.warn('IOExtend properties', error);
        if (shown()) showStatus(message('view.propertiesFailed'), true);
      });
    } else showResult();
  } catch (error) {
    if (!open.controller.signal.aborted)
      showStatus(() => t('view.failed', { detail: localize(error.localized ?? error.message) }), true);
  } finally {
    dismissEarlyGeometry(open);
    open.frame?.remove();
    if (open.url) URL.revokeObjectURL(open.url);
    disposeScratch(open.scratch);
    finish(open);
  }
}

for (const button of [openButton, replaceButton]) {
  button.addEventListener('click', () => {
    stopIsolationReload?.();
    input.click();
  });
}

input.addEventListener('change', () => {
  selectViewerFile(input.files[0]);
  input.value = '';
});

cancelButton.addEventListener('click', () => {
  if (!opening) return;
  const open = opening;
  open.controller.abort();
  dismissEarlyGeometry(open);
  finish(open);
  showStatus(message('view.canceled'));
  (viewer.hidden ? openButton : replaceButton).focus();
});

dismissButton.addEventListener('click', () => {
  showStatus('');
  (viewer.hidden ? openButton : replaceButton).focus();
});

function openDrop(files) {
  if (workspace.hidden || opening || isModelSelectionLocked()) return;
  if (files.length > 1) showStatus(message('oneViewerFile'), true);
  else selectViewerFile(files[0]);
}

window.addEventListener('message', event => {
  if (event.source !== viewer.contentWindow || event.origin !== 'null') return;
  if (event.data?.type === 'ioviewer-drop' && Array.isArray(event.data.files)) openDrop(event.data.files);
  else if (event.data?.type === 'ioviewer-page-request' && displayedFiles)
    viewer.contentWindow.postMessage({ type: 'ioviewer-pages', files: displayedFiles }, '*');
  else if (event.data?.type === 'ioviewer-properties-request' && displayedScratch?.properties) {
    const send = properties => event.source.postMessage({ type: 'ioviewer-properties', ...properties }, '*');
    displayedScratch.properties.then(send, () => send());
  }
});

window.addEventListener('dragenter', event => {
  if (app.dataset.mode !== 'view' || !event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  dragDepth++;
  if (!opening && !isModelSelectionLocked()) workspace.classList.add('dragging');
});

window.addEventListener('dragleave', () => {
  if (dragDepth > 0 && --dragDepth === 0) workspace.classList.remove('dragging');
});

window.addEventListener('dragover', event => {
  if (app.dataset.mode !== 'view' || !event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = opening || isModelSelectionLocked() ? 'none' : 'copy';
});

window.addEventListener('drop', event => {
  if (app.dataset.mode !== 'view' || !event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  dragDepth = 0;
  workspace.classList.remove('dragging');
  openDrop(event.dataTransfer.files);
});

window.addEventListener('pagehide', event => {
  if (event.persisted) return;
  opening?.controller.abort();
  disposeScratch(displayedScratch);
});

document.addEventListener('localechange', () => {
  if (statusText) status.textContent = statusText();
  opening?.updateElapsed?.();
  syncViewerLanguage();
});
function openPendingFile() {
  if (workspace.hidden) return;
  if (!pendingFile) {
    syncViewerLanguage();
    return;
  }
  const file = pendingFile;
  pendingFile = undefined;
  openFile(file);
}

document.addEventListener('model-file-selected', ({ detail: file }) => {
  stopIsolationReload?.();
  if (opening) {
    opening.controller.abort();
    finish(opening);
  }
  pendingFile = file;
  openPendingFile();
});
document.addEventListener('view-activated', openPendingFile);
document.addEventListener('operation-statechange', updateOpenButtons);
setupLanguage();
cleanAbandonedScratch();
