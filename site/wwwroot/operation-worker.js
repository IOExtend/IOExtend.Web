import { exportFormats, extensionOf, isRevit } from './formats.js';
import { targetReleases } from './revit-versions.js';
import { createResultStorage } from './operation-result-storage.js';

const downgradePayloadPath = '/scratch/downgrade-payloads';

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

export async function runOperation(dotnet, { file, format, target, scratchDirectory, allowLoss }, useRecordWorkers = false) {
  let memoryError;
  let localStorage;
  let gzip;
  let records;
  try {
    const downgrade = format === 'downgrade';
    const probe = format === 'revit-version';
    const spec = exportFormats(file.name).find(candidate => candidate.id === format);
    if (!file.size || (downgrade || probe ? !isRevit(file.name) : !spec))
      fail('invalidOperation');
    const revitIfc = isRevit(file.name) && (format === 'ifc' || format === 'ifc-parameters');
    const recordWorkers = eligibleRecordWorkerCount(downgrade && useRecordWorkers, file.size);

    let progress = {};
    let bytesRead = 0;
    let bytesWritten = 0;
    let lastUpdate = -Infinity;
    function publish(force = false) {
      if (probe || (!force && performance.now() - lastUpdate < 250)) return;
      lastUpdate = performance.now();
      self.postMessage({ progress: { ...progress, bytesRead, bytesWritten } });
    }
    function stage(phase, completed = 0, total = 0) {
      const changed = phase !== progress.phase || total !== progress.total;
      progress = { phase, completed, total };
      publish(changed || (total > 0 && completed === total));
    }

    stage('runtime');
    const builder = !probe && isRevit(file.name)
      ? dotnet.withEnvironmentVariable('MONO_GC_PARAMS', garbageCollectorParams(revitIfc && scratchDirectory, recordWorkers))
      : dotnet;
    const runtime = await builder.withModuleConfig({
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
    function heapRange(address, count) {
      const start = address >>> 0;
      const bytes = runtime.localHeapViewU8().subarray(start, start + count);
      if (bytes.length !== count) throw new RangeError('Invalid WebAssembly buffer.');
      return bytes;
    }
    runtime.setModuleImports('operation', {
      reportProgress: stage,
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
        console.debug('IFC timing', detail, JSON.stringify({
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
    const largeWindow = isRevit(file.name) && (downgrade || format === 'ifc' || format === 'ifc-parameters' || format === 'html');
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
      args = spec.args(input, output);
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
      if (count > 0 && stream.path.startsWith('/result/') &&
          progress.phase !== 'report' && stream.path !== report) {
        bytesWritten += count;
        stage('write');
      }
      return count;
    };
    if (downgrade) {
      const read = fs.read;
      fs.read = function (stream, ...args) {
        if (progress.phase === 'write' && stream.path === output && !stream.isWrite)
          stage('verify');
        try { return read.call(this, stream, ...args); }
        catch (error) {
          if (stream.path === downgradePayloadPath) throw new fs.ErrnoError(29);
          throw error;
        }
      };
    }
    const ifcScratch = revitIfc && scratchDirectory && typeof Runner.RunIfcWithScratch === 'function';
    const cacheAvailable = downgrade && scratchDirectory && typeof Runner.RunDowngradeWithPayloadCache === 'function';
    const scratchPaths = ifcScratch ? ['/scratch/partitions', '/scratch/export'] : cacheAvailable ? [downgradePayloadPath] : [];
    localStorage = await createResultStorage(fs, output, scratchDirectory, downgrade ? 24 : 2, scratchPaths, downgrade);
    const cachePayloads = cacheAvailable && localStorage;
    if (downgrade && !cachePayloads && typeof Runner.RunDowngradeWithRecordWorkers === 'function' &&
        recordWorkers > 0) {
      try {
        const { createRecordPool } = await import('./downgrade-record-pool.js');
        records = await createRecordPool(recordWorkers);
      } catch (error) {
        console.warn('Не удалось запустить параллельную обработку записей RVT.', error);
      }
    }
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
    if (ifcScratch && localStorage) {
      runtime.Module._ioextend_set_sgen_pool?.(1);
      fs.mkdir('/scratch');
      try {
        if (typeof Runner.RunIfcWithDirectScratch === 'function' && typeof runtime.localHeapViewU8 === 'function') {
          scratchNodes = scratchPaths.map(path => {
            fs.writeFile(path, new Uint8Array());
            return fs.lookupPath(path).node;
          });
          response = Runner.RunIfcWithDirectScratch(argumentsJson);
        } else {
          response = Runner.RunIfcWithScratch(argumentsJson);
        }
      }
      finally {
        for (const path of scratchPaths) {
          if (fs.analyzePath(path).exists) fs.unlink(path);
        }
      }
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
    const diagnostics = [result.output.trim(), result.diagnostics.trim()].filter(Boolean).join('\n');
    const exists = path => fs.analyzePath(path).exists;
    const stem = file.name.slice(0, -extensionOf(file.name).length);
    if (result.exitCode !== 0 || !exists(output)) {
      const lines = result.diagnostics.trim().split(/\r?\n/);
      const error = result.error || lines.find(line => /^error:/i.test(line)) || lines.at(-1);
      self.postMessage({
        error,
        localized: error ? undefined : { key: 'missingOutput' },
        diagnostics,
      });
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
    records?.stop();
    gzip?.stop();
    try { localStorage?.close(); }
    catch (error) { console.warn('Не удалось закрыть временные файлы операции.', error); }
  }
}

export function eligibleRecordWorkerCount(enabled, size) {
  if (!enabled || !globalThis.crossOriginIsolated || size < 64 * 1024 * 1024) return 0;
  const cores = navigator.hardwareConcurrency || 1;
  const highMemory = navigator.deviceMemory >= 8;
  if (highMemory && cores >= 24 && size >= 1024 * 1024 * 1024) return 8;
  return Math.max(0, Math.min(highMemory ? 4 : 2, cores - 1));
}

function garbageCollectorParams(directIfc, recordWorkers) {
  if (directIfc) return 'soft-heap-limit=512m,nursery-size=32m';
  // Leave address space for the final compound-file checks after the writer finishes.
  return recordWorkers > 0 ? 'soft-heap-limit=384m' : 'soft-heap-limit=512m';
}
