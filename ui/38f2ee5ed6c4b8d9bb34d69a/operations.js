import { distinctDroppedPaths, droppedFiles } from './dropped-files.js';
import { canView, exportFormats, extensionOf, findModels, isRevit, needsFolder, viewerFormats } from './formats.js';
import { targetReleases } from './revit-versions.js';
import { formatNumber, hasTranslation, localize, message, t } from './i18n.js';
import { createScratch, disposeScratch } from './scratch-directory.js';

const pageOptions = new URLSearchParams(location.search);
// Workers decode the geometry of a Revit model beside the reader: eight on a device with 16 or more cores, four with 8 or
// more, in both cases with the memory for them (Chromium reports the memory). Eight beat four on the large models measured.
// ?geometryWorkers=4 or =8 asks for that many anywhere, ?geometryWorkers=0 refuses them.
const workersAsked = pageOptions.get('geometryWorkers');
const roomy = navigator.deviceMemory >= 8;
export const sourceGeometryWorkers = workersAsked === '4' || workersAsked === '8' ? Number(workersAsked)
  : workersAsked === null && roomy && navigator.hardwareConcurrency >= 16 ? 8
  : workersAsked === null && roomy && navigator.hardwareConcurrency >= 8 ? 4 : 0;
const garbageCollector = pageOptions.has('gcHeapLimit') || pageOptions.has('gcNursery')
  ? { heapLimit: pageOptions.get('gcHeapLimit') ?? undefined, nursery: pageOptions.get('gcNursery') ?? undefined }
  : undefined;

const byId = id => document.getElementById(id);
const app = byId('app');
const workspace = byId('workspace');
const panel = byId('operations');
const drop = byId('operation-drop');
const input = byId('operation-input');
const targetVersion = byId('target-version');
const targetProfile = byId('target-profile');
const clearTargetProfile = byId('clear-target-profile');
const allowDowngradeOmissions = byId('allow-downgrade-omissions');
const sourceVersion = byId('source-version');
const chooseFile = byId('choose-operation');
const folderInput = byId('operation-folder');
const chooseFolder = byId('choose-operation-folder');
const modelChoice = byId('operation-model');
const showTileFiles = byId('show-operation-tile-files');
const submit = byId('run-operation');
const cancel = byId('cancel-operation');
const status = byId('operation-status');
const progress = byId('operation-progress');
const phaseLabel = byId('operation-phase');
const stageMeter = byId('operation-meter');
const batch = byId('operation-batch');
const batchMeter = byId('operation-batch-meter');
const phaseUnits = {
  partitions: 'streams', 'r22-layout': 'streams', 'element-records': 'blocks', 'element-blocks': 'passes',
  'parameter-stream': 'bytes', 'recover-geometry': 'passes', 'geometry-blocks': 'blocks',
  'element-properties': 'blocks', 'build-model': 'records', 'finalize-model': 'passes', meshes: 'elements',
};
const downgradePhases = ['runtime', 'metadata', 'profile', 'plan', 'rewrite', 'write', 'verify', 'report', 'download'];
const downloads = byId('operation-downloads');
const allFormats = byId('select-formats');
const optional = byId('optional-formats');
const tabs = [...document.querySelectorAll('.tools-nav a')];
const modes = {
  export: {
    accept: viewerFormats.join(','),
  },
  downgrade: {
    accept: '.rvt,.rfa',
  },
};
const states = Object.fromEntries(Object.keys(modes).map(mode =>
  [mode, { selected: new Set(), results: [], message: '', error: false }]));
// `modelSource` is the path of the model and the files chosen with it, `offered` the folder chosen on this page.
let mode, task, modelFile, modelSource, wantedModel, offered, selection = 0;

const accepts = (mode, file, source) => file && (mode === 'export'
  ? exportFormats(file.name, source?.faroFolder).length > 0 : !source?.faroFolder && isRevit(file.name));
const currentFormats = () => modelFile ? exportFormats(modelFile.name, modelSource?.faroFolder) : [];
export const isModelSelectionLocked = () => Boolean(task);

function formatOption(state, format) {
  const label = document.createElement('label');
  label.className = 'format-option';
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.value = format.id;
  checkbox.checked = state.selected.has(format.id);
  checkbox.disabled = Boolean(task);
  checkbox.addEventListener('change', () => {
    if (checkbox.checked) state.selected.add(format.id);
    else state.selected.delete(format.id);
    updateControls(state);
  });
  const text = document.createElement('span');
  text.textContent = format.title;
  const suffix = document.createElement('small');
  suffix.textContent = format.suffix;
  text.append(suffix);
  label.append(checkbox, text);
  return label;
}

function renderFormats(state) {
  const formats = currentFormats();
  const primary = formats.filter(format => !format.optional);
  const additional = formats.filter(format => format.optional);
  byId('formats-empty').hidden = formats.length > 0;
  allFormats.hidden = !primary.length;
  optional.hidden = !additional.length;
  byId('format-list').replaceChildren(...primary.map(format => formatOption(state, format)));
  byId('optional-format-list').replaceChildren(...additional.map(format => formatOption(state, format)));
}

function downloadLink(file, url, label) {
  const link = document.createElement('a');
  link.href = url;
  link.download = file.name;
  link.textContent = label;
  link.setAttribute('aria-label', `${label} ${file.name}`);
  return link;
}

function renderResults(state) {
  byId('operation-results').hidden = !state.results.length;
  downloads.replaceChildren(...state.results.map(result => {
    const item = document.createElement('li');
    item.className = 'operation-result';
    const title = document.createElement('p');
    title.textContent = result.file?.name ?? t(result.title);
    item.append(title);
    if (result.file) item.append(downloadLink(result.file, result.url, t('save')));
    if (result.error) {
      const error = document.createElement('p');
      error.textContent = localize(result.error);
      error.setAttribute('data-error', '');
      item.append(error);
    }
    if (result.diagnostics || result.report) {
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = t('diagnostics');
      const diagnostics = document.createElement('pre');
      diagnostics.textContent = result.diagnostics;
      details.append(summary);
      if (result.diagnostics) details.append(diagnostics);
      if (result.report) details.append(downloadLink(result.report, result.reportUrl, t('saveReport')));
      item.append(details);
    }
    return item;
  }));
}

function clearResults(state) {
  for (const result of state.results) {
    if (result.url) URL.revokeObjectURL(result.url);
    if (result.reportUrl) URL.revokeObjectURL(result.reportUrl);
    disposeScratch(result.scratch);
  }
  state.results = [];
}

function updateControls(state) {
  const running = Boolean(task);
  chooseFile.disabled = chooseFolder.disabled = modelChoice.disabled = allFormats.disabled = running;
  showTileFiles.disabled = running;
  targetVersion.disabled = running || mode !== 'downgrade' || !targetReleases(state.version).length;
  drop.classList.toggle('busy', running);
  for (const checkbox of panel.querySelectorAll('input[type=checkbox]')) checkbox.disabled = running;
  targetProfile.disabled = allowDowngradeOmissions.disabled = targetVersion.disabled || !state.target;
  clearTargetProfile.disabled = targetProfile.disabled;
  clearTargetProfile.hidden = !targetProfile.files.length;
  submit.disabled = running || !accepts(mode, modelFile, modelSource) ||
    (mode === 'export' ? !state.selected.size : !state.target);
  cancel.hidden = task?.mode !== mode || !running;
}

function showStatus(state, message, error = false) {
  state.message = message;
  state.error = error;
  if (states[mode] !== state) return;
  status.textContent = localize(message);
  status.toggleAttribute('data-error', error);
}

function showFile() {
  drop.toggleAttribute('data-file', Boolean(modelFile));
  byId('operation-file').textContent = modelFile?.name ?? t('dropHere');
  // A scan that is a folder has no size of its own.
  byId('operation-accept').textContent = modelFile
    ? modelFile.size ? fileSize(modelFile.size) : ''
    : modes[mode].accept.replaceAll('.', '').toUpperCase().split(',').join(', ');
  chooseFile.textContent = t(modelFile ? 'chooseAnother' : 'chooseFile');
  chooseFolder.hidden = mode !== 'export';
  const choosingModel = mode === 'export' && offered && offered.files === modelSource?.files;
  modelChoice.hidden = !choosingModel || offered.models.length < 2;
  showTileFiles.hidden = !choosingModel || !offered.withTiles;
}

function showVersions(state) {
  const versions = targetReleases(state.version);
  targetVersion.replaceChildren(new Option(t('chooseVersion'), ''),
    ...versions.map(year => new Option(`Revit ${year}`, year)));
  targetVersion.value = state.target || '';
  sourceVersion.textContent = state.versionError ? t('versionError') : state.probe ? t('versionProbe')
    : state.version ? t(versions.length ? 'detectedVersion' : 'noEarlierVersion', { year: state.version })
      : t('chooseSourceRvt');
  sourceVersion.toggleAttribute('data-error', Boolean(state.versionError));
}

async function inspectVersion(state) {
  if (!accepts('downgrade', modelFile, modelSource) || state.probe || state.version || state.versionError) return;
  const controller = new AbortController();
  state.probe = controller;
  showVersions(state);
  try {
    const result = await runWorker({ mode: 'downgrade', signal: controller.signal },
      { file: modelFile, format: 'revit-version' });
    if (state.probe === controller) state.version = result.version;
  } catch {
    if (state.probe === controller) state.versionError = true;
  } finally {
    if (state.probe === controller) {
      state.probe = undefined;
      if (mode === 'downgrade') {
        showVersions(state);
        updateControls(state);
      }
    }
  }
}

function fileSize(size) {
  const [unit, factor] = size >= 1_000_000_000 ? ['gigabyte', 1_000_000_000]
    : size >= 1_000_000 ? ['megabyte', 1_000_000] : size >= 1000 ? ['kilobyte', 1000] : ['byte', 1];
  return formatNumber(size / factor, { style: 'unit', unit, maximumFractionDigits: 2 });
}

function elapsed(start, now) {
  const seconds = Math.floor((now - start) / 1000);
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}

function renderClock(job) {
  if (progress.hidden || mode !== job.mode) return;
  const now = performance.now();
  byId('operation-elapsed').textContent = t('operationTime', {
    elapsed: elapsed(job.started, now), stageTime: elapsed(job.stageStarted, now),
  });
}

function renderProgress() {
  progress.hidden = !task || mode !== task.mode;
  if (progress.hidden) return;
  const { phase, completed, total, bytesRead, bytesWritten } = task.progress;
  const unit = phaseUnits[phase];
  const key = `phase.${phase}`;
  const title = `${t(hasTranslation(key) ? key : 'phase.decode')} · ${task.label()}`;
  if (phaseLabel.textContent !== title) phaseLabel.textContent = title;
  if (total > 0) {
    stageMeter.max = total;
    stageMeter.value = completed;
    const display = unit === 'bytes' ? fileSize : formatNumber;
    const count = t('count', { completed: display(completed), total: display(total) });
    byId('operation-count').textContent =
      t('stagePercent', { percent: Math.floor(100 * stageMeter.position), count }) +
      (unit && unit !== 'bytes' ? ` · ${t(`unit.${unit}`)}` : '');
  } else {
    stageMeter.removeAttribute('value');
    const step = task.mode === 'downgrade' ? downgradePhases.indexOf(phase) + 1 : 0;
    byId('operation-count').textContent = step ? t('step', { step, total: downgradePhases.length }) : '';
  }
  byId('operation-io').textContent = [
    bytesRead ? t('readBytes', { size: fileSize(bytesRead) }) : '',
    bytesWritten ? t('writtenBytes', { size: fileSize(bytesWritten) }) : '',
  ].filter(Boolean).join(' · ');
  batch.hidden = task.total === 1;
  if (!batch.hidden) {
    batchMeter.max = task.total;
    batchMeter.value = task.index;
    byId('operation-batch-label').textContent = t('batchCount', { done: task.index, total: task.total });
  }
  renderClock(task);
}

function route() {
  const requested = location.hash.slice(1);
  const previous = mode;
  mode = Object.hasOwn(modes, requested) ? requested : 'view';
  for (const tab of tabs) {
    if (tab.hash === '#' + mode) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
  app.dataset.mode = mode;
  workspace.hidden = mode !== 'view';
  panel.hidden = mode === 'view';
  workspace.classList.remove('dragging');
  if (panel.hidden) {
    if (mode !== previous) document.dispatchEvent(new Event('view-activated'));
    return;
  }
  const settings = modes[mode];
  const state = states[mode];
  byId('operation-title').textContent = t(`${mode}Title`);
  byId('operation-description').textContent = t(`${mode}Description`);
  byId('export-settings').hidden = mode !== 'export';
  byId('downgrade-settings').hidden = mode !== 'downgrade';
  input.accept = settings.accept;
  submit.textContent = t(`${mode}Action`);
  showFile();
  if (mode === 'downgrade') {
    showVersions(state);
    inspectVersion(state);
  }
  renderFormats(states.export);
  renderResults(state);
  showStatus(state, state.message, state.error);
  updateControls(state);
  renderProgress();
}

export function selectModelFile(file, source) {
  if (task) return;
  wantedModel = undefined;
  selection++;
  if (accepts('export', file, source)) {
    modelFile = file;
    modelSource = source;
    targetProfile.value = '';
    allowDowngradeOmissions.checked = false;
    for (const state of Object.values(states)) {
      state.probe?.abort();
      state.probe = state.version = state.versionError = state.target = undefined;
      state.selected.clear();
      clearResults(state);
      showStatus(state, '');
    }
    route();
  }
  document.dispatchEvent(new CustomEvent('model-file-selected', { detail: { file, source } }));
}

function selectFile(file) {
  const state = states[mode];
  if (!state || !file || task) return;
  selection++;
  wantedModel = undefined;
  if (!(mode === 'export' ? canView(file.name) : accepts(mode, file)) || !file.size) {
    showStatus(state, message(!file.size ? 'emptyFile' : 'badFormat'), true);
    return;
  }
  if (needsFolder(file.name)) {
    wantedModel = file.name;
    showStatus(state, message('folderNeeded', { name: file.name }));
    chooseFolder.focus();
    return;
  }
  selectModelFile(file);
}

// Takes the first model of a folder and lists the others beside it.
function selectFiles(files) {
  if (mode !== 'export' || task) return;
  selection++;
  const wanted = wantedModel;
  const models = findModels(files, { wanted });
  if (!models.length) {
    showStatus(states.export, wanted ? message('folderWithout', { name: wanted }) : message('folderEmpty'), true);
    return;
  }
  const expanded = !wanted && models.some(({ file }) => file.name.toLowerCase() === 'tileset.json')
    ? findModels(files, { includeTiles: true }) : models;
  offered = { models, files, withTiles: expanded.length > models.length ? expanded : undefined };
  listOffered();
  selectOffered(0);
}

function listOffered() {
  modelChoice.replaceChildren(...offered.models.map(({ path }, index) => new Option(path, index)));
}

function selectOffered(index) {
  const { file, path, faroFolder, loose } = offered.models[index];
  selectModelFile(file, { path, faroFolder, loose, files: offered.files });
}

function runWorker(job, data, onProgress) {
  job.signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const entry = job.mode === 'downgrade' ? './downgrade-worker.js'
      : data.files ? './scene-reader.js' : './export-worker.js';
    const worker = new Worker(new URL(entry, import.meta.url), { type: 'module' });
    function finish(callback, value) {
      job.signal.removeEventListener('abort', abort);
      worker.onmessage = worker.onmessageerror = worker.onerror = null;
      worker.terminate();
      callback(value);
    }
    const abort = () => finish(reject, job.signal.reason);
    job.signal.addEventListener('abort', abort, { once: true });
    worker.onerror = event => {
      event.preventDefault();
      finish(reject, Object.assign(new Error(), { localized: message('workerFailed') }));
    };
    worker.onmessageerror = event => {
      event.preventDefault();
      finish(reject, Object.assign(new Error(), { localized: message('workerResult') }));
    };
    worker.onmessage = ({ data: result }) => {
      if (result.progress) onProgress?.(result.progress);
      else if (result.error || result.localized) {
        const error = new Error(result.error);
        error.localized = result.localized;
        error.diagnostics = result.diagnostics;
        error.missingFiles = result.missingFiles;
        finish(reject, error);
      }
      else finish(resolve, result);
    };
    try {
      const message = job.mode === 'export' && sourceGeometryWorkers ? { ...data, sourceGeometryWorkers } : data;
      worker.postMessage(garbageCollector ? { ...message, garbageCollector } : message);
    }
    catch (error) { finish(reject, error); }
  });
}

async function start(event) {
  event.preventDefault();
  if (submit.disabled) return;
  const state = states[mode];
  const job = { mode, controller: new AbortController() };
  job.signal = job.controller.signal;
  task = job;
  document.dispatchEvent(new Event('operation-statechange'));
  const formats = mode === 'downgrade' ? [{ id: 'downgrade', titleKey: 'revitCopy' }]
    : currentFormats().filter(format => state.selected.has(format.id));
  job.started = performance.now();
  job.total = formats.length;
  clearResults(state);
  renderResults(state);
  showStatus(state, '');
  updateControls(state);
  cancel.focus();
  const timer = setInterval(() => renderClock(job), 1000);

  async function exportGroup(group, index) {
    const format = group[0];
    job.index = index;
    job.label = () => job.mode === 'downgrade' ? `Revit ${state.version} → ${state.target}` : group[job.index - index].title;
    job.progress = undefined;
    const reportProgress = update => {
      const nextIndex = index + (update.resultIndex ?? 0);
      if (update.phase !== job.progress?.phase || nextIndex !== job.index) job.stageStarted = performance.now();
      job.index = nextIndex;
      job.progress = update;
      renderProgress();
    };
    reportProgress({ phase: 'prepare' });
    let scratch;
    try {
      scratch = await createScratch('ioextend-operation', job.signal);
      if (group.length > 1 && !scratch) return false;
      const request = format.tool === 'SceneReader' ? {
        ...modelSource ?? { path: modelFile.name, files: [{ file: modelFile, path: modelFile.name }] },
        format: format.id, suffix: format.suffix,
      } : {
        file: modelFile, format: format.id, target: state.target,
        sceneFormats: group.length > 1 ? group.map(item => item.id) : undefined,
        targetProfile: job.mode === 'downgrade' ? targetProfile.files[0] : undefined,
        allowLoss: job.mode === 'downgrade' && allowDowngradeOmissions.checked,
      };
      let result = await runWorker(job, { ...request, scratchDirectory: scratch?.directory, relaxedGc: job.mode === 'export' }, reportProgress);
      if (result.restartStrict) {
        // The collector ran with relaxed parameters and the model is too large for them: run it again, strictly.
        job.signal.throwIfAborted();
        reportProgress({ phase: 'prepare' });
        const released = scratch;
        scratch = undefined;
        await disposeScratch(released);
        scratch = await createScratch('ioextend-operation', job.signal);
        if (group.length > 1 && !scratch) return false;
        result = await runWorker(job, { ...request, scratchDirectory: scratch?.directory }, reportProgress);
      }
      job.signal.throwIfAborted();
      if (result.separate) return false;
      const results = result.results ?? [result];
      if (results.length !== group.length)
        throw Object.assign(new Error(), { localized: message('workerResult') });
      job.missingFiles ||= result.missingFiles;
      for (const [i, item] of results.entries()) {
        if (item.file) {
          state.results.push({ ...item, url: URL.createObjectURL(item.file),
            reportUrl: item.report ? URL.createObjectURL(item.report) : undefined,
            scratch: item.storedLocally ? scratch : undefined });
          if (item.storedLocally) scratch = undefined;
        } else {
          state.results.push({ title: group[i].titleKey, error: item.localized ?? item.error, diagnostics: item.diagnostics });
        }
      }
    } catch (error) {
      if (job.signal.aborted) throw error;
      if (group.length > 1 && error.localized?.key === 'operationMemory') return false;
      job.missingFiles ||= error.missingFiles;
      job.noGeometry ||= error.localized?.key === 'view.noGeometry';
      for (const item of group)
        state.results.push({ title: item.titleKey, error: error.localized ?? error.message, diagnostics: error.diagnostics });
    } finally {
      disposeScratch(scratch);
    }
    if (mode === job.mode) renderResults(state);
    return true;
  }

  try {
    for (let index = 0; index < formats.length;) {
      let end = index + 1;
      if (formats[index].tool === 'RevitScene')
        while (formats[end]?.tool === 'RevitScene') end++;
      const group = formats.slice(index, end);
      if (!(await exportGroup(group, index)))
        for (const [offset, format] of group.entries()) await exportGroup([format], index + offset);
      index = end;
    }
    const completed = state.results.filter(result => result.file).length;
    // Files chosen one by one can still miss the ones beside them.
    const wholeFolder = modelSource && !modelSource.loose && modelSource.path.includes('/');
    // A dataset reader can return no geometry without reporting missing companion files.
    const askFolder = job.mode === 'export' && (
      job.missingFiles && (!wholeFolder || extensionOf(modelFile.name) === '.nwl') ||
      !wholeFolder && !completed && job.noGeometry && needsFolder(modelFile.name));
    if (askFolder) wantedModel = modelFile.name;
    showStatus(state, askFolder ? message('view.missingFiles') : completed === formats.length ? message('done')
      : completed ? message('partlyDone', { done: completed, total: formats.length }) : message('failed'), !completed);
  } catch (error) {
    showStatus(state, job.signal.aborted ? message('operationCanceled') : error.localized ?? error.message, !job.signal.aborted);
  } finally {
    clearInterval(timer);
    task = undefined;
    document.dispatchEvent(new Event('operation-statechange'));
    renderProgress();
    const focused = document.activeElement === cancel;
    if (!panel.hidden) updateControls(states[mode]);
    if (focused) submit.focus();
  }
}

chooseFile.addEventListener('click', () => input.click());
input.addEventListener('change', () => { selectFile(input.files[0]); input.value = ''; });
chooseFolder.addEventListener('click', () => folderInput.click());
folderInput.addEventListener('change', () => {
  selectFiles(Array.from(folderInput.files, file => ({ file, path: file.webkitRelativePath })));
  folderInput.value = '';
});
modelChoice.addEventListener('change', () => selectOffered(modelChoice.value));
showTileFiles.addEventListener('click', () => {
  if (task || !offered?.withTiles || offered.files !== modelSource?.files) return;
  offered.models = offered.withTiles;
  offered.withTiles = undefined;
  listOffered();
  modelChoice.selectedIndex = offered.models.findIndex(({ path }) => path === modelSource.path);
  showFile();
  modelChoice.focus();
});
targetVersion.addEventListener('change', () => {
  const state = states.downgrade;
  state.target = Number(targetVersion.value);
  targetProfile.value = '';
  allowDowngradeOmissions.checked = false;
  updateControls(state);
});
targetProfile.addEventListener('change', () => {
  allowDowngradeOmissions.checked = false;
  updateControls(states.downgrade);
});
clearTargetProfile.addEventListener('click', () => {
  targetProfile.value = '';
  allowDowngradeOmissions.checked = false;
  updateControls(states.downgrade);
  targetProfile.focus();
});
byId('operation-form').addEventListener('submit', start);
cancel.addEventListener('click', () => task?.controller.abort());
allFormats.addEventListener('click', () => {
  const state = states.export;
  for (const format of currentFormats().filter(format => !format.optional)) state.selected.add(format.id);
  renderFormats(state);
  updateControls(state);
});
for (const type of ['dragenter', 'dragover', 'dragleave', 'drop']) {
  window.addEventListener(type, event => {
    if (panel.hidden || !event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    if (type === 'dragover') event.dataTransfer.dropEffect = task ? 'none' : 'copy';
    drop.classList.toggle('dragging', !task && (type === 'dragenter' || type === 'dragover'));
    if (type !== 'drop' || task) return;
    const state = states[mode];
    const current = ++selection;
    const isCurrent = () => !task && states[mode] === state && current === selection;
    droppedFiles(event.dataTransfer).then(files => {
      // Another file may have been chosen while the folder was being listed.
      if (!isCurrent()) return;
      if (files.length === 1 && !files[0].path.includes('/')) selectFile(files[0].file);
      else if (mode === 'export') selectFiles(distinctDroppedPaths(files));
      else showStatus(state, message('oneFile'), true);
    }, error => {
      if (isCurrent()) showStatus(state, error.message, true);
    });
  });
}
window.addEventListener('hashchange', route);
document.addEventListener('localechange', route);
route();
