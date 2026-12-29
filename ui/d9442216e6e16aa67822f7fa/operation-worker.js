import { createInputReader } from './input-reader.js';
import { exportFormats, extensionOf, isRevit } from './formats.js';
import { targetReleases } from './revit-versions.js';
import { createResultStorage, revitTemporaryPrefix } from './operation-result-storage.js';
import { relaxedGcElementLimit, relaxedGcParams } from './relaxed-gc.js';

const downgradePayloadPath = '/scratch/downgrade-payloads';
const memoryMessage = /Garbage collector could not allocate|Out of memory|Cannot enlarge memory/i;

function fail(key, values) {
  throw Object.assign(new Error(key), { localized: { key, values } });
}

function mountInput(fs, directory, file, onRead, largeWindow = false) {
  fs.mkdir(directory);
  const name = file.name.replace(/[\\/:\u0000-\u001f]/g, '_');
  const path = directory + '/' + name;
  fs.writeFile(path, new Uint8Array());
  const { node } = fs.lookupPath(path);
  node.usedBytes = file.size;
  node.timestamp = file.lastModified;
  const read = createInputReader(file, new FileReaderSync(), largeWindow, onRead);
  node.stream_ops = { ...node.stream_ops,
    read(stream, buffer, offset, length, position) {
      const count = Math.min(length, Math.max(0, file.size - position));
      if (count && !read(position, buffer, offset, count)) fail('sourceReadFailed');
      return count;
    },
  };
  return path;
}

export async function runOperation(dotnet, { file, format, sceneFormats, target, targetProfile, scratchDirectory, allowLoss, sourceGeometryWorkers, garbageCollector, relaxedGc }, useRecordWorkers = false) {
  let memoryError;
  let heavyModel = false;
  let relaxed = false;
  let localStorage;
  let gzip;
  let records;
  let geometry;
  let partitionInflater;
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
    const recordWorkers = eligibleRecordWorkerCount(downgrade && useRecordWorkers, file.size);
    const geometryWorkers = (revitScene || revitIfc) && scratchDirectory && globalThis.crossOriginIsolated &&
      Number.isInteger(sourceGeometryWorkers) && sourceGeometryWorkers > 0
      ? Math.max(0, Math.min(sourceGeometryWorkers, 8, (navigator.hardwareConcurrency || 1) - 1))
      : 0;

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
      if (phase === 'class-schema') partitionInflater?.close();
      if (sceneSpecs && phase === 'encode' && total === sceneSpecs.length) {
        resultIndex = completed;
        completed = total = 0;
      }
      const changed = phase !== progress.phase || total !== progress.total || resultIndex !== progress.resultIndex;
      progress = { phase, completed, total, resultIndex };
      publish(changed || (total > 0 && completed === total));
    }

    stage('runtime');
    const appliesGcParameters = !probe && isRevit(file.name);
    const nurserySize = revitIfc || revitScene ? 32 : 0;
    // Page options that set the collector explicitly (?gcHeapLimit, ?gcNursery) win over the relaxed profile.
    relaxed = relaxedGc === true && revitScene && Boolean(scratchDirectory) && !garbageCollector;
    const gcParameters = !appliesGcParameters ? ''
      : relaxed ? relaxedGcParams
      : garbageCollectorParams(scratchDirectory ? nurserySize : 0, recordWorkers, garbageCollector);
    if (appliesGcParameters && garbageCollector) console.info(`MONO_GC_PARAMS=${gcParameters}`);
    const builder = appliesGcParameters && gcParameters
      ? dotnet.withEnvironmentVariable('MONO_GC_PARAMS', gcParameters)
      : dotnet;
    const exportBuilder = scratchDirectory && (revitIfc || revitScene)
      ? builder.withEnvironmentVariable('RVTIO_COMPACT_FACE_ARCHIVE', '1')
      : builder;
    let recordWasm;
    if (geometryWorkers) {
      try {
        const { createGeometryBridge } = await import('./geometry-pool.js');
        geometry = createGeometryBridge(exportBuilder, geometryWorkers);
      } catch (error) {
        console.warn('Could not load the Revit geometry worker pool.', error);
      }
    } else if (recordWorkers > 0) {
      exportBuilder.withResourceLoader((type, name, url, integrity) => {
        if (type !== 'dotnetwasm') return null;
        const response = fetch(url, { integrity });
        recordWasm = response.then(result => result.ok ? result.clone().blob() : null).catch(() => null);
        return response;
      });
    }
    const runtime = await exportBuilder.withModuleConfig({
      printErr(message) {
        const line = String(message);
        if (memoryMessage.test(line)) memoryError = line;
        console.error(line);
      },
    }).create();
    let scratchNodes;
    let scratchReads = 0;
    let scratchReadBytes = 0;
    let scratchWrites = 0;
    let scratchWrittenBytes = 0;
    function heapRange(address, count) {
      const start = address >>> 0;
      const bytes = runtime.localHeapViewU8().subarray(start, start + count);
      if (bytes.length !== count) throw new RangeError('Invalid WebAssembly buffer.');
      return bytes;
    }
    runtime.setModuleImports('operation', {
      reportProgress: stage,
      inflatePartitionMembers(input) { return partitionInflater.inflate(input); },
      copyInflatedPacket(output) { return partitionInflater.copyReply(output); },
      reportElementTable(elements) {
        if (!relaxed || elements <= relaxedGcElementLimit) return;
        heavyModel = true;
        throw new Error('The model is too large for the relaxed collector.');
      },
      ...geometry?.imports,
      recordConfigure(source, sourceLength, target, targetLength, latest, latestLength, dropped, droppedLength, sourceWidth, release) {
        return records?.configure({
          source: heapRange(source, sourceLength).slice(),
          target: heapRange(target, targetLength).slice(),
          latest: heapRange(latest, latestLength).slice(),
          dropped: heapRange(dropped, droppedLength).slice(),
          sourceWidth, release,
        }) ?? false;
      },
      recordSetDropped(address, count) {
        return records?.setDropped(heapRange(address, count)) ?? false;
      },
      recordSubmit(address, count, mode) {
        return records?.submit(heapRange(address, count), mode) ?? -1;
      },
      recordCollect(ticket, address, count) {
        return records?.collect(ticket, heapRange(address, count)) ?? -1;
      },
      gzipSubmit(address, count) {
        const start = address >>> 0;
        const input = runtime.localHeapViewU8().subarray(start, start + count);
        return input.length === count ? gzip?.submit(input) ?? -1 : -1;
      },
      gzipCollect(ticket, address, count) {
        const start = address >>> 0;
        const output = runtime.localHeapViewU8().subarray(start, start + count);
        return output.length === count ? gzip?.collect(ticket, output) ?? -1 : -1;
      },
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
    function readInputBytes(count) {
      bytesRead += count;
      publish();
    }
    const input = mountInput(fs, '/input', file, readInputBytes, largeWindow);
    const { Runner } = await runtime.getAssemblyExports(runtime.getConfig().mainAssemblyName);
    if (geometry) {
      const getHeap = typeof runtime.localHeapViewU8 === 'function' ? () => runtime.localHeapViewU8() : undefined;
      await geometry.start(Runner, getHeap && (() => getHeap().byteLength), getHeap);
    }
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
      let profile;
      if (targetProfile) {
        if (!targetProfile.size || extensionOf(targetProfile.name) !== '.rvt')
          fail('invalidTargetProfile', { year: target });
        profile = mountInput(fs, '/target-profile', targetProfile, readInputBytes);
        let profileYear;
        try { profileYear = Runner.ReadRevitVersion(profile); }
        catch { fail('invalidTargetProfile', { year: target }); }
        if (profileYear !== target) fail('invalidTargetProfile', { year: target });
      } else {
        const response = await fetch(new URL(`./profiles/${target}.rvt`, import.meta.url));
        if (!response.ok) fail('profileFailed', { year: target });
        profile = `/result/profile-${target}.rvt`;
        fs.writeFile(profile, new Uint8Array(await response.arrayBuffer()));
      }
      args = ['downgrade', input, '--target-profile', profile, '--output', output, '--report', report];
      if (allowLoss === true) args.push('--allow-loss');
    } else {
      args = sceneOutputs ? [input, ...sceneOutputs] : spec.args(input, output);
    }

    const write = fs.write;
    fs.write = function (stream, ...args) {
      let count;
      try { count = write.call(this, stream, ...args); }
      catch (error) {
        if (stream.path === downgradePayloadPath) throw new fs.ErrnoError(29);
        throw error;
      }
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
        try { return read.call(this, stream, ...args); }
        catch (error) {
          if (stream.path === downgradePayloadPath) throw new fs.ErrnoError(29);
          throw error;
        }
      };
    }
    const ifcScratch = revitIfc && scratchDirectory && typeof Runner.RunIfcWithScratch === 'function';
    const canTransferScratch = typeof runtime.localHeapViewU8 === 'function';
    const sceneScratch = revitScene && scratchDirectory && canTransferScratch && typeof Runner.RunRevitSceneWithDirectScratch === 'function';
    if (sceneSpecs && (!sceneScratch || typeof Runner.RunRevitSceneBatch !== 'function')) {
      self.postMessage({ separate: true });
      return;
    }
    const useExportScratch = ifcScratch || sceneScratch;
    const cacheAvailable = downgrade && scratchDirectory && typeof Runner.RunDowngradeWithPayloadCache === 'function';
    const scratchPaths = useExportScratch ? ['/scratch/partitions', '/scratch/export']
      : cacheAvailable ? [downgradePayloadPath] : [];
    localStorage = await createResultStorage(fs, sceneOutputs ?? output, scratchDirectory,
      downgrade ? 24 : sceneOutputs?.length ?? 2, scratchPaths, downgrade, sceneScratch ? file.size : 0);
    if (sceneSpecs && !localStorage) {
      self.postMessage({ separate: true });
      return;
    }
    if (downgrade && typeof Runner.RunDowngradeWithRecordWorkers === 'function' &&
        recordWorkers > 0) {
      try {
        const { createRecordPool } = await import('./downgrade-record-pool.js');
        records = await createRecordPool(recordWorkers, await recordWasm);
      } catch (error) {
        console.warn('Не удалось запустить параллельную обработку записей RVT.', error);
      }
    }
    recordWasm = undefined;
    const cachePayloads = cacheAvailable && localStorage && !records;
    const gzipWorkers = Math.min((navigator.hardwareConcurrency || 1) - 1 - (records ? recordWorkers : 0), 8);
    if (downgrade && !cachePayloads && typeof Runner.RunDowngradeWithCompression === 'function' &&
        globalThis.crossOriginIsolated && gzipWorkers > 0) {
      try {
        const { createGzipPool } = await import('./parallel-gzip/downgrade-gzip-pool.mjs');
        gzip = await createGzipPool(gzipWorkers);
      } catch (error) {
        console.warn('Не удалось запустить параллельное сжатие RVT.', error);
      }
    }
    stage(downgrade ? 'plan' : 'decode');
    const argumentsJson = JSON.stringify(args);
    let response;
    if (useExportScratch && localStorage) {
      // Only the scratch reader can dispatch independent gzip members. If the pool is unavailable
      // the kernel still decodes and validates each member itself.
      const capacity = Math.min(4, (navigator.hardwareConcurrency || 1) - 1);
      if (capacity > 0 && globalThis.crossOriginIsolated && extensionOf(file.name) === '.rvt' &&
          typeof DecompressionStream === 'function' && typeof Runner.EnableBrowserPartitionInflate === 'function') {
        try {
          const { createPartitionInflater } = await import('./partition-inflate.js');
          partitionInflater = createPartitionInflater(capacity);
        } catch (error) {
          console.warn('Could not load the Revit partition inflater.', error);
        }
        if (await partitionInflater?.ready) Runner.EnableBrowserPartitionInflate();
      }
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
    } else if (cachePayloads) {
      fs.mkdir('/scratch');
      try { response = Runner.RunDowngradeWithPayloadCache(argumentsJson); }
      finally {
        try {
          if (fs.analyzePath(downgradePayloadPath).exists) fs.unlink(downgradePayloadPath);
        } catch (error) {
          console.warn('Не удалось сразу удалить временный кэш даунгрейда.', error);
        }
      }
    } else if (downgrade && records) {
      response = Runner.RunDowngradeWithRecordWorkers(argumentsJson, records.capacity, gzip?.capacity ?? 0);
      console.info('RVT RECORD WORKERS ' + JSON.stringify(records.stats()));
    } else if (downgrade && gzip) {
      response = Runner.RunDowngradeWithCompression(argumentsJson, gzip.capacity);
    } else {
      response = Runner.Run(downgrade ? 'RvtIO.Cli' : spec.tool, argumentsJson);
    }
    const result = JSON.parse(response);
    if (relaxed && (heavyModel || (result.exitCode !== 0 && outOfMemory(memoryError ?? result.error)))) {
      self.postMessage({ restartStrict: true });
      return;
    }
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
    if (relaxed && (heavyModel || outOfMemory(memoryError ?? message) || error?.name === 'OutOfMemoryException')) {
      self.postMessage({ restartStrict: true });
      return;
    }
    self.postMessage(memoryError || error?.name === 'OutOfMemoryException'
      ? { localized: { key: 'operationMemory' }, diagnostics: memoryError ?? message }
      : { error: error?.localized ? undefined : message, localized: error?.localized ?? (!message ? { key: 'processFailed' } : undefined) });
  } finally {
    partitionInflater?.close();
    geometry?.close();
    records?.stop();
    gzip?.stop();
    try { localStorage?.close(); }
    catch (error) { console.warn('Не удалось закрыть временные файлы операции.', error); }
  }
}

function outOfMemory(text) {
  return memoryMessage.test(text ?? '') || /OutOfMemoryException/i.test(text ?? '');
}

// Eight workers beat four on a 24-thread host for the large sources measured; smaller sources are not measured.
const wideRecordPoolBytes = 128 * 1024 * 1024;

export function eligibleRecordWorkerCount(enabled, size) {
  if (!enabled || !globalThis.crossOriginIsolated || size < 64 * 1024 * 1024) return 0;
  const cores = navigator.hardwareConcurrency || 1;
  const highMemory = navigator.deviceMemory >= 8;
  if (highMemory && cores >= 24 && size >= wideRecordPoolBytes) return 8;
  return Math.max(0, Math.min(highMemory ? 4 : 2, cores - 1));
}

export function garbageCollectorParams(nurserySize, recordWorkers, { heapLimit, nursery } = {}) {
  // Leave address space for the final compound-file checks after the writer finishes.
  const defaultLimit = !nurserySize && recordWorkers > 0 ? 384 : 512;
  // Experimental page options for measuring large models: ?gcHeapLimit=<MiB>|none&gcNursery=<MiB>.
  const limit = heapLimit === 'none' ? 0 : megabytes('gcHeapLimit', heapLimit, 128, 3072) ?? defaultLimit;
  const young = megabytes('gcNursery', nursery, 4, 256, true) ?? nurserySize;
  return [limit && `soft-heap-limit=${limit}m`, young && `nursery-size=${young}m`].filter(Boolean).join(',');
}

function megabytes(name, value, min, max, powerOfTwo = false) {
  if (value === undefined || value === null) return undefined;
  const size = typeof value === 'string' && /^[1-9]\d{0,3}$/.test(value) ? Number(value) : NaN;
  if (size >= min && size <= max && (!powerOfTwo || (size & (size - 1)) === 0)) return size;
  console.warn(`Ignoring ${name}=${value}: expected ${powerOfTwo ? 'a power of two ' : ''}from ${min} to ${max} MiB.`);
  return undefined;
}
