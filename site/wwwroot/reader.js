import './reader-host.js';
import { dotnet } from './_framework/dotnet.js';
import * as profile from './reader-profile.js';
import { relaxedGcElementLimit, relaxedGcParams } from './relaxed-gc.js';
import { createInputReader } from './input-reader.js';
import { bufferScratchFile, cacheSceneScratch } from './reader-scratch.js';
import { viewerTheme } from './viewer-theme.js';

const { pooledGc, rvtGcParams, threaded } = profile;
const parallel = profile.decoders;

const memoryError = /garbage collector could not allocate|failed to allocate memory for the lock free allocator|out of memory|outofmemoryexception|cannot enlarge memory|could not allocate \d+.* bytes/i;
// Release versions of Mono can report the eglib allocation failure with its text stripped.
const monoAllocatorError = /\[MONO\] [^\r\n]*\/eglib\/gmem\.c:\d+ <disabled>/;
const runtimeTrap = /memory access out of bounds/;
const scratchCacheBytes = 512 * 1024 * 1024;
const localizedErrors = new Set([
  'emptyFile', 'chooseRvtNwc', 'view.noGeometry', 'view.pageFailed',
  'view.profileMissing', 'view.scratchFailed', 'view.rangeRead', 'view.outOfRange',
]);

const dropScript = `<script>
  function reportFirstFrame() {
    const error = document.getElementById('ioviewer-message');
    if (error && !error.hidden) {
      parent.postMessage({ type: 'ioviewer-page-error', error: error.textContent }, '*');
    } else if (window.__ioviewer?.ready) {
      window.__ioviewer.ready.then(() => parent.postMessage({ type: 'ioviewer-page-ready' }, '*'));
    } else {
      requestAnimationFrame(reportFirstFrame);
    }
  }
  requestAnimationFrame(reportFirstFrame);

  window.addEventListener('dragover', event => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });

  window.addEventListener('drop', event => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    parent.postMessage({ type: 'ioviewer-drop', files: Array.from(event.dataTransfer.files) }, '*');
  });
</script>`;

function viewerPage(bytes) {
  // The upstream standalone template ends with the closing body and HTML tags.
  const tailOffset = Math.max(0, bytes.length - 256);
  const tail = new TextDecoder().decode(bytes.subarray(tailOffset));
  const closeBody = tail.lastIndexOf('</body>');
  if (closeBody === -1) throw new Error('view.pageFailed');

  const offset = bytes.length - new TextEncoder().encode(tail.slice(closeBody)).length;
  return new Blob([bytes.subarray(0, offset), `<style>${viewerTheme}</style>`, dropScript, bytes.subarray(offset)], {
    type: 'text/html;charset=utf-8'
  });
}

self.onmessage = async ({ data }) => {
  if (data.parameterWorker && parallel) return parallel.startDecoder(dotnet, data);
  const { file, scratchDirectory, sourceGeometryWorkers } = data;
  let decoders;
  let geometry;
  let partitionInflater;
  let exhaustedMemory = false;
  let restartStrict = false;
  let exhaustedStorage = false;
  let trapped = false;
  let loadingRuntime = false;
  const scratch = [];
  const scratchLengths = [0, 0];
  let scratchBytes = 0;
  const logError = console.error;
  console.error = (...messages) => {
    // Mono emits the reason before throwing an opaque WebAssembly ExitStatus.
    for (const message of messages) {
      if (typeof message !== 'string' && !(message instanceof Error)) continue;
      const diagnostic = String(message);
      exhaustedMemory ||= memoryError.test(diagnostic) || monoAllocatorError.test(diagnostic);
      trapped ||= runtimeTrap.test(diagnostic);
    }
    logError.apply(console, messages);
  };

  let result;
  let relaxed = false;
  try {
    const isRvt = /\.rvt$/i.test(file.name);
    if (parallel && isRvt && crossOriginIsolated) decoders = parallel.createDecoders(dotnet);
    const revit = /\.(?:rvt|rfa)$/i.test(file.name);
    relaxed = data.relaxedGc === true && isRvt && pooledGc && !threaded;
    const budget = revit && pooledGc ? { available: scratchCacheBytes } : null;
    if (scratchDirectory && globalThis.FileSystemFileHandle?.prototype.createSyncAccessHandle) {
      try {
        for (const name of ['partitions', 'triangles']) {
          const handle = await scratchDirectory.getFileHandle(name, { create: true });
          const fileHandle = await handle.createSyncAccessHandle();
          // The page builder removes 'triangles' and consumes only 'partitions'.
          const backing = revit && pooledGc && name === 'triangles'
            ? cacheSceneScratch(fileHandle, undefined, { discardOnClose: true }) : fileHandle;
          scratch.push(bufferScratchFile(backing, budget, { batchWrites: name === 'partitions' }));
        }
      } catch (error) {
        if (!['SecurityError', 'NotAllowedError', 'NotSupportedError'].includes(error.name)) throw error;
        console.debug('Временное хранилище недоступно. Используем обычное чтение модели.');
      }
    }
    let warnings = 0;
    let errors = 0;
    let triangles = 0;
    let html;
    let failure;
    let totalInputBytes = 0;
    let maxWindowBytes = 0;
    let lastLoggedPercent = -1;
    let checkingContainer = true;
    let nextContainerReport = 0;
    const fileReader = new FileReaderSync();
    const readInput = createInputReader(file, fileReader, revit, length => {
      totalInputBytes += length;
      maxWindowBytes = Math.max(maxWindowBytes, length);
      if (checkingContainer && performance.now() >= nextContainerReport) {
        nextContainerReport = performance.now() + 500;
        self.postMessage({ progress: { percent: 5, key: 'view.checkBytes', completed: totalInputBytes / (1024 * 1024) } });
      }
    }, revit && pooledGc && scratch.length === 2 ? scratchCacheBytes : 0);
    function finishContainer() {
      if (!checkingContainer) return;
      checkingContainer = false;
      readInput.finishContainer();
    }
    loadingRuntime = true;
    if (threaded) {
      dotnet.withEnvironmentVariable('DOTNET_PROCESSOR_COUNT', String(Math.min(4, navigator.hardwareConcurrency || 1)));
      // .NET 10's generated interpreter stubs import a heap capped at 2 GiB.
      dotnet.withRuntimeOptions(['--no-jiterpreter-traces-enabled']);
    }
    // Mono's WebAssembly heap cannot shrink. Collect temporary RVT decode data before growing it.
    const runtime = revit
      ? dotnet.withEnvironmentVariable('MONO_GC_PARAMS', relaxed ? relaxedGcParams : rvtGcParams)
      : dotnet;
    if (revit && scratch.length === 2) runtime.withEnvironmentVariable('RVTIO_COMPACT_FACE_ARCHIVE', '1');
    if (isRvt && scratch.length === 2 && crossOriginIsolated && !threaded && !decoders &&
        typeof DecompressionStream === 'function') {
      const capacity = Math.min(4, (navigator.hardwareConcurrency || 1) - 1);
      if (capacity > 0) {
        try {
          const { createPartitionInflater } = await import('./partition-inflate.js');
          partitionInflater = createPartitionInflater(capacity);
        } catch (error) {
          console.warn('Could not load the Revit partition inflater.', error);
        }
      }
    }
    if (isRvt && scratch.length === 2 && crossOriginIsolated && !threaded && !decoders &&
        profile.parallelSourceGeometry === true && sourceGeometryWorkers > 0) {
      const capacity = Math.min(sourceGeometryWorkers, (navigator.hardwareConcurrency || 1) - 1);
      if (capacity > 0) {
        try {
          const { createGeometryBridge } = await import('./geometry-pool.js');
          geometry = createGeometryBridge(runtime, capacity, true);
        } catch (error) {
          console.warn('Could not load the Revit geometry worker pool.', error);
        }
      }
    }
    const { getAssemblyExports, getConfig, localHeapViewU8, Module, setModuleImports } = await runtime.create();
    if (geometry) setModuleImports('operation', geometry.imports);
    if (threaded)
      console.debug('IOExtend shared heap', localHeapViewU8().buffer instanceof SharedArrayBuffer);
    const setSgenPool = Module?._ioextend_set_sgen_pool;
    if (pooledGc && typeof setSgenPool !== 'function')
      throw new Error('view.profileMissing');
    function transfer(index, offset, address, count, writing) {
      const handle = scratch[index];
      const start = address >>> 0;
      const bytes = localHeapViewU8().subarray(start, start + count);
      if (!handle || bytes.length !== count) throw new Error('view.scratchFailed');
      if (!writing) return handle.read(bytes, { at: offset });
      if (checkingContainer) finishContainer();
      let written;
      try {
        written = handle.write(bytes, { at: offset });
      } catch (error) {
        exhaustedStorage = error.name === 'QuotaExceededError' || /no space available/i.test(error.message);
        throw error;
      }
      const previous = scratchBytes;
      scratchLengths[index] = Math.max(scratchLengths[index], offset + written);
      scratchBytes = scratchLengths[0] + scratchLengths[1];
      const interval = 256 * 1024 * 1024;
      if (Math.floor(previous / interval) < Math.floor(scratchBytes / interval))
        console.debug('IOExtend scratch', JSON.stringify({ scratchBytes, wasmBytes: localHeapViewU8().byteLength }));
      return written;
    }
    setModuleImports('viewer', {
      ...decoders?.imports,
      ...(partitionInflater && {
        inflatePartitionMembers: partitionInflater.inflate,
        copyInflatedPacket: partitionInflater.copyReply,
      }),
      updateGcProfile(phase, total) {
        if (phase === 'build-model' && total > 0) setSgenPool(1);
      },
      reportElementTable(elements) {
        console.debug('IOExtend gc profile', JSON.stringify({ relaxed, elements, limit: relaxedGcElementLimit }));
        if (!relaxed || elements <= relaxedGcElementLimit) return;
        restartStrict = true;
        throw new Error('view.heavyModel');
      },
      scratchTransfer: transfer.bind(null, 0),
      triangleTransfer: transfer.bind(null, 1),
      resetPartitionScratch() {
        scratch[0].truncate(0);
        const partitionBytes = scratchLengths[0];
        scratchLengths[0] = 0;
        scratchBytes = scratchLengths[1];
        if (partitionBytes > 0)
          console.debug('IOExtend partitions released', JSON.stringify({ partitionBytes, scratchBytes }));
      },
      reportCluster(count) { triangles = count; },
      reportHtml(bytes) { html = viewerPage(bytes); },
      reportEarlyHtml(bytes) {
        try { self.postMessage({ earlyHtml: viewerPage(bytes) }); }
        catch (error) { console.debug('IOExtend preliminary viewer:', error.message); }
      },
      reportFailure(detail, parallelFailure) {
        failure = Object.assign(new Error(detail), { parallelFailure });
      },
      reportScene(elements, instances, geometries) {
        console.debug('IOExtend scene', JSON.stringify({ elements, instances, geometries, warnings, errors }));
      },
      readRange(offset, destination) {
        if (offset < 0 || destination.length > file.size - offset) throw new Error('view.outOfRange');
        if (!readInput(offset, destination, 0, destination.length)) throw new Error('view.rangeRead');
      },
      reportProgress(percent, key, completed, total) {
        // The element count can still restart the reader before partition inflation.
        if (key === 'view.partitions') geometry?.warmup();
        if (key === 'phase.class-schema') {
          readInput.releasePrefix();
          partitionInflater?.close();
          // Element records and source geometry also allocate major heap blocks.
          // Group them before those passes grow the non-shrinking WASM heap.
          if (pooledGc) setSgenPool(1);
        }
        if (key === 'phase.element-properties') decoders?.retireIdleDecoders();
        finishContainer();
        if (key === 'view.geometry') {
          console.debug('IOExtend geometry', JSON.stringify({ key, completed, total, wasmBytes: localHeapViewU8().byteLength }));
        }
        if (percent !== lastLoggedPercent) {
          console.debug('IOExtend memory', JSON.stringify({
            percent, fileBytes: file.size, totalInputBytes, maxWindowBytes, wasmBytes: localHeapViewU8().byteLength, scratchBytes
          }));
          lastLoggedPercent = percent;
        }
        self.postMessage({ progress: { percent, key, completed, total } });
      },
      reportDiagnostics(warningCount, errorCount) {
        warnings = warningCount;
        errors = errorCount;
        self.postMessage({ progress: { percent: 96, key: 'view.prepare' } });
      }
    });

    const exports = await getAssemblyExports(getConfig().mainAssemblyName);
    loadingRuntime = false;
    self.postMessage({ progress: { percent: 5, key: 'view.check' } });
    nextContainerReport = performance.now() + 500;
    const { Program } = exports;
    if (geometry) {
      // Prepare the bridge now. The first partition starts workers after the GC decision.
      const startup = await Promise.allSettled([
        geometry.start(Program, () => localHeapViewU8().byteLength, localHeapViewU8, { deferUntilPartitions: true }),
        readInput.prefetch(budget),
      ]);
      for (const result of startup) if (result.status === 'rejected') throw result.reason;
    }
    if (decoders) await decoders.connect(Program, localHeapViewU8);
    if (partitionInflater) {
      if (typeof Program.EnableBrowserPartitionInflate === 'function' && await partitionInflater.ready)
        Program.EnableBrowserPartitionInflate();
      else partitionInflater.close();
    }
    const openPaged = data.earlyPreview && Program.OpenPagedModelWithPreview || Program.OpenPagedModel;
    const bytes = scratch.length === 2 && typeof openPaged === 'function'
      ? await openPaged(file.name, file.size)
      : await Program.OpenModel(file.name, file.size, scratch.length === 2);
    if (failure) throw failure;
    if (bytes?.length) html = viewerPage(bytes);
    if (!(triangles > 0) && !html) throw new Error('view.pageFailed');
    if (triangles > 0) scratch[0].commit?.();
    result = { warnings, errors, ...(triangles > 0 ? { triangles } : { html }) };
  } catch (error) {
    const detail = error?.message;
    const outOfMemory = exhaustedMemory || memoryError.test(detail ?? '');
    exhaustedStorage ||= error?.name === 'QuotaExceededError' || /no space available/i.test(detail ?? '');
    if (exhaustedStorage)
      result = { localized: { key: 'view.storage' } };
    else if (outOfMemory)
      result = { localized: { key: 'view.memory' } };
    else if (localizedErrors.has(detail))
      result = { localized: { key: detail } };
    else result = detail ? { error: detail } : { localized: { key: 'processFailed' } };
    if (relaxed && !exhaustedStorage && (restartStrict || outOfMemory)) {
      console.debug('IOExtend gc profile', JSON.stringify({ restart: restartStrict ? 'heavy' : 'memory' }));
      result = { restartStrict: true, ...result };
    }
    if (threaded && !exhaustedStorage)
      result.retryable = loadingRuntime || outOfMemory || trapped || error?.parallelFailure === true ||
        error instanceof WebAssembly.RuntimeError || runtimeTrap.test(detail ?? '');
  } finally {
    console.error = logError;
    geometry?.close();
    decoders?.close();
    partitionInflater?.close();
    for (const handle of scratch) {
      try {
        handle.close();
      } catch (error) {
        console.warn('Не удалось закрыть временные данные модели.', error);
      }
    }
  }
  self.postMessage(result);
};
