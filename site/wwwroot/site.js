import { formatNumber, lang, localize, message, setupLanguage, t } from './i18n.js';
import { distinctDroppedPaths, droppedFiles } from './dropped-files.js';
import { canView, extensionOf, findModels, isLargeNavisworks, isRevit, needsFolder, usesMainReader, viewerFormats } from './formats.js';
import { isModelSelectionLocked, selectModelFile, sourceGeometryWorkers } from './operations.js';
import * as readerProfile from './reader-profile.js';
import { cleanAbandonedScratch, createScratch, disposeScratch } from './scratch-directory.js';

const { fallbackReader, fastReader, threaded } = readerProfile;

const app = document.querySelector('#app');
const workspace = document.querySelector('#workspace');
const dropArea = document.querySelector('#drop-area');
const input = document.querySelector('#file-input');
const folderInput = document.querySelector('#folder-input');
const openButton = document.querySelector('#open-file');
const folderButton = document.querySelector('#open-folder');
const replaceButton = document.querySelector('#replace-file');
const replaceFolderButton = document.querySelector('#replace-folder');
const cancelButton = document.querySelector('#cancel');
const dismissButton = document.querySelector('#dismiss-status');
const status = document.querySelector('#status');
const statusFolder = document.querySelector('#status-folder');
const statusModels = document.querySelector('#status-models');
const statusModel = document.querySelector('#status-model');
const openModelButton = statusModels.querySelector('button[type="submit"]');
const showTileFiles = document.querySelector('#show-tile-files');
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
const fastReaderSupported = fastReader && navigator.deviceMemory >= 8 && navigator.hardwareConcurrency >= 5;
const useViewerIsolation = threaded || fastReaderSupported || readerProfile.recordWorkers === true ||
  sourceGeometryWorkers > 0 && readerProfile.parallelSourceGeometry === true;

function canUseFastReader(file) {
  return fastReaderSupported && /\.rvt$/i.test(file.name) && file.size <= fastReaderMaxBytes &&
    crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined';
}

let opening;
let pendingFile;
let offered;
let wantedModel;
let displayedScratch;
let displayedFiles;
let elapsedTimer;
let modelUrl;
let dragDepth = 0;
let droppedFolder;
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
  statusFolder.hidden = statusModels.hidden = true;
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
  const locked = Boolean(opening) || isModelSelectionLocked();
  for (const button of [openButton, folderButton, replaceButton, replaceFolderButton, statusFolder, openModelButton, showTileFiles])
    button.disabled = locked;
}

function showProgress(open, { percent, key, completed, total, level, label }) {
  if (opening !== open) return;
  openingMeter.value = Math.max(openingMeter.value, percent);
  workspace.style.setProperty('--opened', `${openingMeter.value}%`);
  percentLabel.textContent = `≈ ${openingMeter.value}%`;
  showStatus(() => {
    const options = { maximumFractionDigits: 1 };
    const values = {
      completed: formatNumber(completed ?? 0, options),
      total: formatNumber(total ?? 0, options),
      level: formatNumber(level ?? 0),
    };
    const withCount = total > 0 && ['view.decodeFound', 'view.wallGeometry', 'view.decodeGeometry'].includes(key);
    return [open.recovering && t('view.fallback'), key ? t(key, values) : label,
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
      if (result?.error || result?.localized)
        settle(reject, Object.assign(new Error(result.error), {
          localized: result.localized, retryable: result.retryable, restartStrict: result.restartStrict,
          missingFiles: result.missingFiles,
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
  let stop;
  scratch.properties = new Promise((resolve, reject) => {
    function finish(callback, value) {
      worker.terminate();
      scratch.reader = undefined;
      scratch.stopProperties = undefined;
      scratch.directory.removeEntry('triangles').catch(error => console.debug('IOExtend scratch', error.message));
      callback(value);
    }
    stop = () => finish(reject, new Error('The properties were stopped.'));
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
  scratch.stopProperties = stop;
  scratch.properties.catch(() => {});
}

async function prepareScratch(open) {
  if (!isRevit(open.file.name) && !isLargeNavisworks(open.file)) return;
  open.scratch = await createScratch('ioviewer-open', open.controller.signal);
  return open.scratch?.directory;
}

function setViewerSource(frame, source) {
  const url = new URL(source);
  const settings = new URLSearchParams({ ioextendLang: lang });
  if (frame.dataset.unknownLengthUnit === '1') settings.set('ioextendUnknownLengthUnit', '1');
  url.hash = settings;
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
  if (open.unknownLengthUnit) frame.dataset.unknownLengthUnit = '1';
  else delete frame.dataset.unknownLengthUnit;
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
    frame.getBoundingClientRect(); // lay the frame out now: a small page can start before it has a size
  });
}

function selectViewerFile(file) {
  if (!(file instanceof File) || opening || isModelSelectionLocked()) return;
  droppedFolder = undefined;
  if (!canView(file.name)) {
    showStatus(message('badFormat'), true);
    return;
  }

  if (file.size === 0) {
    showStatus(message('emptyFile'), true);
    return;
  }
  if (needsFolder(file.name)) askForFolder(file.name);
  else selectModelFile(file);
}

function askForFolder(name) {
  showStatus(message('folderNeeded', { name }));
  offerFolder(name);
  statusFolder.focus();
}

function offerFolder(name) {
  wantedModel = name;
  statusFolder.hidden = false;
}

function selectModel({ file, path, faroFolder, loose }, files) {
  selectModelFile(file, !faroFolder && usesMainReader(file) ? undefined : { path, files, faroFolder, loose });
}

function showModelChoices(selected = 0) {
  const choices = document.createDocumentFragment();
  offered.models.forEach(({ path }, index) => choices.append(new Option(path, index)));
  statusModel.replaceChildren(choices);
  statusModel.selectedIndex = selected;
  showTileFiles.hidden = !offered.withTiles;
  statusModels.hidden = false;
  statusModel.focus();
}

// Opens the model of a folder, or lets the user pick one of several.
function selectViewerFiles(files, wanted) {
  if (opening || isModelSelectionLocked()) return;
  droppedFolder = undefined;
  const models = findModels(files, { wanted });
  // Tile payloads can swamp the default list, but the same extensions are also used by stand-alone models.
  const expanded = !wanted && models.some(({ file }) => file.name.toLowerCase() === 'tileset.json')
    ? findModels(files, { includeTiles: true }) : models;
  const withTiles = expanded.length > models.length ? expanded : undefined;
  if (!models.length) {
    showStatus(wanted ? message('folderWithout', { name: wanted }) : message('folderEmpty'), true);
    if (wanted) offerFolder(wanted);
  } else if (models.length === 1 && !withTiles) selectModel(models[0], files);
  else {
    offered = { models, files, withTiles };
    showStatus(message('chooseModel'));
    showModelChoices();
  }
}

async function openFile({ file, source }) {
  const started = performance.now();
  const mainReader = !source?.faroFolder && usesMainReader(file);
  if (mainReader && threaded && (!crossOriginIsolated || typeof SharedArrayBuffer === 'undefined')) {
    if (!fallbackReader) {
      showStatus(message('workerFailed'), true);
      return;
    }
    readerPath = fallbackReader;
  }
  // Files dropped or chosen one by one can still miss the ones beside them.
  const wholeFolder = source && !source.loose && source.path.includes('/');
  const canRetryWithFolder = !wholeFolder || extensionOf(file.name) === '.nwl';
  const open = { file, started, controller: new AbortController() };
  opening = open;
  showStatus(message('loadKernel'));
  updateOpenButtons();
  cancelButton.hidden = false;
  startOpeningProgress();

  try {
    let scratchDirectory, result, frame;
    // The reader of the shown model may still write its properties, and two readers need twice the memory.
    // Its properties job is stopped before either reader starts and the shown geometry stays. The job settles at once.
    const { signal } = open.controller;
    displayedScratch?.stopProperties?.();
    await Promise.race([
      displayedScratch?.properties?.catch(() => {}),
      new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })),
    ]);
    signal.throwIfAborted();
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
    if (!mainReader)
      result = await runWorker(open, './scene-reader.js', source ?? { path: file.name, files: [{ file, path: file.name }] },
        readerStartupTimeout);
    if (!result) {
      scratchDirectory = await prepareScratch(open);
      const readerData = relaxedGc => ({
        file, scratchDirectory, relaxedGc,
        sourceGeometryWorkers: readerPath === './reader.js' ? sourceGeometryWorkers : 0,
      });
      try {
        try {
          result = await runWorker(open, readerPath, readerData(readerPath === './reader.js' && !strictReader), readerStartupTimeout);
        } catch (error) {
          open.controller.signal.throwIfAborted();
          if (!error.restartStrict) throw error;
          // The collector ran with relaxed parameters and the model is too large for them: read it again, strictly.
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
        readerPath = fallbackReader;
        open.recovering = true;
        openingMeter.value = 0;
        showProgress(open, { percent: 0, key: 'loadKernel' });
        await disposeScratch(open.scratch);
        open.scratch = undefined;
        open.controller.signal.throwIfAborted();
        scratchDirectory = await prepareScratch(open);
        result = await runWorker(open, readerPath, { file, scratchDirectory }, readerStartupTimeout);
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
    open.unknownLengthUnit = result.unknownLengthUnit;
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
      if (result.missingFiles && canRetryWithFolder) {
        showStatus(message('view.missingFiles'));
        offerFolder(file.name);
      } else if (result.unknownLengthUnit) {
        const diagnostic = result.errors ? 'view.readErrors' : result.warnings ? 'view.readWarnings' : null;
        showStatus(() => [t('view.unknownLengthUnit'), diagnostic && t(diagnostic)].filter(Boolean).join(' '), !!result.errors);
      } else if (result.errors) showStatus(message('view.readErrors'), true);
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
    if (!open.controller.signal.aborted) {
      showStatus(() => t('view.failed', { detail: localize(error.localized ?? error.message) }), true);
      // Some folder-backed readers return an empty scene without a missing-file diagnostic.
      if ((error.missingFiles && canRetryWithFolder) ||
          (!wholeFolder && error.localized?.key === 'view.noGeometry' && needsFolder(file.name)))
        offerFolder(file.name);
    }
  } finally {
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

input.accept = viewerFormats.join(',');
input.addEventListener('change', () => {
  selectViewerFile(input.files[0]);
  input.value = '';
});

for (const button of [folderButton, replaceFolderButton, statusFolder]) {
  button.addEventListener('click', () => {
    stopIsolationReload?.();
    if (button !== statusFolder) wantedModel = undefined;
    folderInput.click();
  });
}

folderInput.addEventListener('change', () => {
  selectViewerFiles(Array.from(folderInput.files, file => ({ file, path: file.webkitRelativePath })), wantedModel);
  folderInput.value = '';
});

statusModels.addEventListener('submit', event => {
  event.preventDefault();
  selectModel(offered.models[statusModel.value], offered.files);
});

showTileFiles.addEventListener('click', () => {
  const selected = offered.models[statusModel.value]?.path;
  offered.models = offered.withTiles;
  offered.withTiles = undefined;
  showModelChoices(Math.max(0, offered.models.findIndex(({ path }) => path === selected)));
});

cancelButton.addEventListener('click', () => {
  if (!opening) return;
  const open = opening;
  open.controller.abort();
  finish(open);
  showStatus(message('view.canceled'));
  (viewer.hidden ? openButton : replaceButton).focus();
});

dismissButton.addEventListener('click', () => {
  showStatus('');
  (viewer.hidden ? openButton : replaceButton).focus();
});

const canOpenDrop = () => !workspace.hidden && !opening && !isModelSelectionLocked();

function openDrop(files) {
  if (!canOpenDrop()) return;
  if (files.length === 1 && !files[0].path.includes('/')) selectViewerFile(files[0].file);
  else selectViewerFiles(distinctDroppedPaths(files));
}

window.addEventListener('message', event => {
  if (event.source !== viewer.contentWindow || event.origin !== 'null') return;
  // The sandboxed frame cannot read a folder, so the page takes over the files dragged above it.
  if (event.data?.type === 'ioviewer-drag') workspace.classList.add('dragging');
  else if (event.data?.type === 'ioviewer-drop' && Array.isArray(event.data.files)) {
    workspace.classList.remove('dragging');
    openDrop(event.data.files.map(file => ({ file, path: file.name })));
  } else if (event.data?.type === 'ioviewer-page-request' && displayedFiles)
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

// The pointer moves only without a drag: the files may have left the window before the page took them over.
window.addEventListener('pointermove', () => {
  dragDepth = 0;
  workspace.classList.remove('dragging');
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
  if (!canOpenDrop()) return;
  // Listing a large folder takes time, and a model chosen meanwhile replaces it.
  const drop = droppedFolder = {};
  const isCurrent = () => droppedFolder === drop && canOpenDrop();
  showStatus(message('view.check'));
  droppedFiles(event.dataTransfer).then(files => {
    if (!isCurrent()) return;
    showStatus('');
    openDrop(files);
  }, error => {
    if (isCurrent()) showStatus(() => t('view.failed', { detail: error.message }), true);
  });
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
  const selection = pendingFile;
  pendingFile = undefined;
  openFile(selection);
}

document.addEventListener('model-file-selected', ({ detail: selection }) => {
  stopIsolationReload?.();
  droppedFolder = undefined;
  if (opening) {
    opening.controller.abort();
    finish(opening);
  }
  pendingFile = selection;
  openPendingFile();
});
document.addEventListener('view-activated', openPendingFile);
document.addEventListener('operation-statechange', updateOpenButtons);
setupLanguage();
cleanAbandonedScratch();
