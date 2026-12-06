import { exportFormats, extensionOf, isRevit } from './formats.js';
import { targetReleases } from './revit-versions.js';
import { createResultStorage, revitTemporaryPrefix } from './operation-result-storage.js';

function fail(key, values) {
  throw Object.assign(new Error(key), { localized: { key, values } });
}

function mountInput(fs, directory, file, onRead, windowSize) {
  fs.mkdir(directory);
  const name = file.name.replace(/[\\/:\u0000-\u001f]/g, '_');
  const path = directory + '/' + name;
  fs.writeFile(path, new Uint8Array());
  const { node } = fs.lookupPath(path);
  node.usedBytes = file.size;
  node.timestamp = file.lastModified;
  const reader = new FileReaderSync();
  const windowCount = (16 * 1024 * 1024) / windowSize;
  const cache = new Map();
  node.stream_ops = { ...node.stream_ops,
    read(stream, buffer, offset, length, position) {
      const count = Math.min(length, Math.max(0, file.size - position));
      let copied = 0;
      while (copied < count) {
        const start = position - position % windowSize;
        let bytes = cache.get(start);
        if (!bytes) {
          if (cache.size === windowCount) cache.delete(cache.keys().next().value);
          bytes = new Uint8Array(reader.readAsArrayBuffer(file.slice(start, start + windowSize)));
          onRead?.(bytes.length);
        } else {
          cache.delete(start);
        }
        cache.set(start, bytes);
        const inside = position - start;
        const take = Math.min(count - copied, bytes.length - inside);
        if (take <= 0) fail('sourceReadFailed');
        buffer.set(bytes.subarray(inside, inside + take), offset + copied);
        position += take;
        copied += take;
      }
      return copied;
    },
  };
  return path;
}

export async function runOperation(dotnet, { file, format, sceneFormats, target, scratchDirectory, allowLoss }) {
  let memoryError;
  let localStorage;
  try {
    const downgrade = format === 'downgrade';
    const probe = format === 'revit-version';
    const available = exportFormats(file.name);
    const spec = available.find(candidate => candidate.id === format);
    if (!file.size || (downgrade || probe ? !isRevit(file.name) : !spec))
      fail('invalidOperation');
    const revitIfc = isRevit(file.name) && (format === 'ifc' || format === 'ifc-parameters');
    const revitScene = spec?.tool === 'RevitScene';
    let sceneSpecs;
    if (sceneFormats !== undefined) {
      if (!revitScene || !Array.isArray(sceneFormats) || sceneFormats.length < 2 || sceneFormats.length > 3 ||
          sceneFormats[0] !== format || new Set(sceneFormats).size !== sceneFormats.length)
        fail('invalidOperation');
      sceneSpecs = sceneFormats.map(id => available.find(candidate => candidate.id === id));
      if (sceneSpecs.some(item => item?.tool !== 'RevitScene')) fail('invalidOperation');
    }

    let progress = {};
    let resultIndex = 0;
    let bytesRead = 0;
    let bytesWritten = 0;
    let lastUpdate = -Infinity;
    function publish(force = false) {
      if (probe || (!force && performance.now() - lastUpdate < 250)) return;
      lastUpdate = performance.now();
      self.postMessage({ progress: { ...progress, bytesRead, bytesWritten } });
    }
    function stage(phase, completed = 0, total = 0) {
      if (sceneSpecs && phase === 'encode' && total === sceneSpecs.length) {
        resultIndex = completed;
        completed = total = 0;
      }
      const changed = phase !== progress.phase || total !== progress.total || resultIndex !== progress.resultIndex;
      progress = { phase, completed, total, resultIndex };
      publish(changed || (total > 0 && completed === total));
    }

    stage('runtime');
    const nurserySize = revitIfc ? 32 : revitScene ? 16 : 0;
    const gcParameters = scratchDirectory && nurserySize
      ? `soft-heap-limit=512m,nursery-size=${nurserySize}m`
      : 'soft-heap-limit=512m';
    const builder = !probe && isRevit(file.name)
      ? dotnet.withEnvironmentVariable('MONO_GC_PARAMS', gcParameters)
      : dotnet;
    const exportBuilder = scratchDirectory && (revitIfc || revitScene)
      ? builder.withEnvironmentVariable('RVTIO_COMPACT_FACE_ARCHIVE', '1')
      : builder;
    const runtime = await exportBuilder.withModuleConfig({
      printErr(message) {
        const line = String(message);
        if (/Garbage collector could not allocate|Out of memory|Cannot enlarge memory/i.test(line))
          memoryError = line;
        console.error(line);
      },
    }).create();
    let scratchNodes;
    let scratchReads = 0;
    let scratchReadBytes = 0;
    let scratchWrites = 0;
    let scratchWrittenBytes = 0;
    runtime.setModuleImports('operation', {
      reportProgress: stage,
      reportTiming(detail) {
        console.debug(revitScene ? 'Revit scene timing' : 'IFC timing', detail, JSON.stringify({
          wasmBytes: runtime.localHeapViewU8?.().byteLength,
          scratchReads, scratchReadBytes, scratchWrites, scratchWrittenBytes,
        }));
      },
      scratchTransfer(slot, offset, address, count, writing) {
        const node = scratchNodes[slot];
        const start = address >>> 0;
        const buffer = runtime.localHeapViewU8().subarray(start, start + count);
        if (buffer.length !== count) throw new RangeError('Invalid scratch buffer.');
        if (writing) {
          scratchWrites++;
          const written = node.stream_ops.write(null, buffer, 0, count, offset);
          scratchWrittenBytes += written;
          return written;
        }
        scratchReads++;
        const read = node.stream_ops.read(null, buffer, 0, count, offset);
        scratchReadBytes += read;
        return read;
      },
    });
    const fs = runtime.Module.FS;
    const largeWindow = (downgrade && isRevit(file.name)) || revitIfc || revitScene;
    const input = mountInput(fs, '/input', file, count => {
      bytesRead += count;
      publish();
    }, (largeWindow ? 4096 : 64) * 1024);
    const { Runner } = await runtime.getAssemblyExports(runtime.getConfig().mainAssemblyName);
    if (probe) {
      const version = Runner.ReadRevitVersion(input);
      self.postMessage({ version, bytesRead });
      return;
    }
    fs.mkdir('/result');
    const suffix = downgrade ? '.revit-' + target + extensionOf(file.name) : spec.suffix;
    const output = '/result/model' + (downgrade ? extensionOf(file.name) : suffix);
    const sceneOutputs = sceneSpecs?.map(item => '/result/model' + item.suffix);
    const report = '/result/downgrade.json';
    let args;
    if (downgrade) {
      stage('metadata');
      if (!targetReleases(Runner.ReadRevitVersion(input)).includes(target)) fail('invalidTarget');
      stage('profile');
      const response = await fetch(new URL(`./profiles/${target}.rvt`, import.meta.url));
      if (!response.ok) fail('profileFailed', { year: target });
      const profile = `/result/profile-${target}.rvt`;
      fs.writeFile(profile, new Uint8Array(await response.arrayBuffer()));
      args = ['downgrade', input, '--target-profile', profile, '--output', output, '--report', report];
      if (allowLoss === true) args.push('--allow-loss');
    } else {
      args = sceneOutputs ? [input, ...sceneOutputs] : spec.args(input, output);
    }

    const write = fs.write;
    fs.write = function (stream, ...args) {
      const count = write.call(this, stream, ...args);
      // Some writers save a temporary sibling and rename it after a successful write.
      if (count > 0 && stream.path.startsWith('/result/') && progress.phase !== 'report' &&
          stream.path !== report && !stream.path.startsWith(report + '.')) {
        bytesWritten += count;
        stage('write');
      }
      return count;
    };
    if (downgrade) {
      const read = fs.read;
      const temporaryPrefix = revitTemporaryPrefix(output);
      fs.read = function (stream, ...args) {
        if (progress.phase === 'write' && !stream.isWrite &&
            (stream.path === output || (stream.path.startsWith(temporaryPrefix) && stream.path.endsWith('.tmp'))))
          stage('verify');
        return read.call(this, stream, ...args);
      };
    }
    const ifcScratch = revitIfc && scratchDirectory && typeof Runner.RunIfcWithScratch === 'function';
    const canTransferScratch = typeof runtime.localHeapViewU8 === 'function';
    const sceneScratch = revitScene && scratchDirectory && canTransferScratch && typeof Runner.RunRevitSceneWithDirectScratch === 'function';
    if (sceneSpecs && (!sceneScratch || typeof Runner.RunRevitSceneBatch !== 'function')) {
      self.postMessage({ separate: true });
      return;
    }
    const scratchPaths = ifcScratch || sceneScratch ? ['/scratch/partitions', '/scratch/export'] : [];
    localStorage = await createResultStorage(fs, sceneOutputs ?? output, scratchDirectory,
      downgrade ? 24 : sceneOutputs?.length ?? 2, scratchPaths, downgrade);
    if (sceneSpecs && !localStorage) {
      self.postMessage({ separate: true });
      return;
    }
    stage(downgrade ? 'plan' : 'decode');
    const argumentsJson = JSON.stringify(args);
    let response;
    if (scratchPaths.length && localStorage) {
      runtime.Module._ioextend_set_sgen_pool?.(1);
      fs.mkdir('/scratch');
      try {
        if (sceneScratch || (canTransferScratch && typeof Runner.RunIfcWithDirectScratch === 'function')) {
          scratchNodes = scratchPaths.map(path => {
            fs.writeFile(path, new Uint8Array());
            return fs.lookupPath(path).node;
          });
          if (sceneSpecs) response = Runner.RunRevitSceneBatch(argumentsJson);
          else response = sceneScratch
            ? Runner.RunRevitSceneWithDirectScratch(argumentsJson)
            : Runner.RunIfcWithDirectScratch(argumentsJson);
        } else {
          response = Runner.RunIfcWithScratch(argumentsJson);
        }
      }
      finally {
        for (const path of scratchPaths) {
          if (fs.analyzePath(path).exists) fs.unlink(path);
        }
      }
    } else if (revitIfc && typeof Runner.RunIfcFromSource === 'function') {
      response = Runner.RunIfcFromSource(argumentsJson);
    } else {
      response = Runner.Run(downgrade ? 'RvtIO.Cli' : spec.tool, argumentsJson);
    }
    const result = JSON.parse(response);
    const diagnostics = [result.output.trim(), result.diagnostics.trim()].filter(Boolean).join('\n');
    const exists = path => fs.analyzePath(path).exists;
    const stem = file.name.slice(0, -extensionOf(file.name).length);
    if (result.exitCode !== 0 || (!sceneSpecs && !exists(output))) {
      const lines = result.diagnostics.trim().split(/\r?\n/);
      const error = result.error || lines.find(line => /^error:/i.test(line)) || lines.at(-1);
      self.postMessage({
        error,
        localized: error ? undefined : { key: 'missingOutput' },
        diagnostics,
      });
      return;
    }
    if (sceneSpecs) {
      if (!Array.isArray(result.outputErrors) || result.outputErrors.length !== sceneSpecs.length) fail('workerResult');
      const results = [];
      stage('download');
      for (const [index, path] of sceneOutputs.entries()) {
        const error = result.outputErrors[index];
        const written = exists(path);
        if (error || !written || !fs.stat(path).size) {
          const key = written ? 'emptyOutput' : 'missingOutput';
          if (written) fs.unlink(path);
          results.push({ error, localized: error ? undefined : { key }, diagnostics });
        } else {
          results.push({ path, name: stem + sceneSpecs[index].suffix });
        }
      }
      localStorage.close();
      const files = await Promise.all(results.map(async item => {
        if (!item.path) return item;
        try {
          const file = await localStorage.result(item.name, item.path);
          return file ? { file, diagnostics, storedLocally: true } : { localized: { key: 'missingOutput' }, diagnostics };
        } catch (error) {
          return { error: error.message || undefined, localized: error.message ? undefined : { key: 'workerResult' }, diagnostics };
        }
      }));
      self.postMessage({ results: files });
      return;
    }
    if (!fs.stat(output).size) fail('emptyOutput');

    stage('download');
    const reportFile = downgrade && exists(report) ? new File([fs.readFile(report)], stem + '.downgrade.json') : undefined;
    const localFile = await localStorage?.result(stem + suffix);
    localStorage?.close();
    const resultFile = localFile ?? new File([fs.readFile(output)], stem + suffix);
    self.postMessage({ file: resultFile, report: reportFile, diagnostics, storedLocally: Boolean(localFile) });
  } catch (error) {
    const message = error?.message;
    self.postMessage(memoryError || error?.name === 'OutOfMemoryException'
      ? { localized: { key: 'operationMemory' }, diagnostics: memoryError ?? message }
      : { error: error?.localized ? undefined : message, localized: error?.localized ?? (!message ? { key: 'processFailed' } : undefined) });
  } finally {
    try { localStorage?.close(); }
    catch (error) { console.warn('Не удалось закрыть временные файлы операции.', error); }
  }
}
