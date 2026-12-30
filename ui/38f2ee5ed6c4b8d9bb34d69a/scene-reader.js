import { dotnet } from '../../scene-reader/_framework/dotnet.33adc6e299524975f7d02ee3.js';
import { extensionOf } from './formats.js';
import { mountFiles, root } from './mount-files.js';
import { createResultStorage } from './operation-result-storage.js';
import { viewerPage } from './viewer-page.js';

const memoryError = /could not allocate|out of memory|outofmemoryexception|cannot enlarge memory|\/eglib\/gmem\.c:\d+ <disabled>/i;
const localizedErrors = new Set(['view.noGeometry', 'view.pageFailed', 'view.rangeRead', 'view.missingFiles']);

// Without a format the viewer gets its page, and with one the Export tab gets a file.
self.onmessage = async ({ data: { files, path, faroFolder = false, format, suffix, scratchDirectory } }) => {
  let outOfMemory = false;
  const logError = console.error;
  console.error = (...messages) => {
    // Mono prints the reason before it stops with an opaque WebAssembly error.
    outOfMemory ||= messages.some(message => memoryError.test(String(message)));
    logError.apply(console, messages);
  };

  let scene = {};
  let result;
  let storage;
  try {
    const { getAssemblyExports, getConfig, Module: { FS: fs }, setModuleImports } = await dotnet.create();
    const source = path.slice(path.lastIndexOf('/') + 1);
    const extension = faroFolder ? '' : extensionOf(source);
    const size = files.find(item => item.path === path)?.file.size;
    let total = 0;
    let nextReport = 0;
    mountFiles(fs, files, length => {
      total += length;
      if (performance.now() < nextReport) return;
      nextReport = performance.now() + 250;
      // The other files of a folder are not known in advance, so the share is counted for a single file only.
      const percent = files.length === 1 ? Math.min(90, 5 + Math.floor(85 * total / size)) : 5;
      self.postMessage({ progress: { percent, key: 'view.checkBytes', completed: total / (1024 * 1024), phase: 'decode', bytesRead: total } });
    }, ['.nwf', '.dwg'].includes(extension));
    const syntheticPaths = new Set(files.filter(item => item.loose).map(item => `${root}/${item.path}`));
    setModuleImports('scene', {
      canonicalInputFile(path, allowSynthetic) {
        if (!path.startsWith(`${root}/`)) return null;
        try {
          // Use each directory's mount lookup, then return the spelling of the node we actually found.
          const { node } = fs.lookupPath(path);
          if (!node || !fs.isFile(node.mode)) return null;
          const actual = fs.getPath(node);
          return allowSynthetic || !syntheticPaths.has(actual) ? actual : null;
        } catch (error) {
          if (error.errno !== 44 && error.errno !== 54) throw error; // ENOENT or ENOTDIR
          return null;
        }
      },
      reportScene(elements, instances, geometries, warnings, errors, missingFiles) {
        scene = { warnings, errors, missingFiles };
        console.debug('IOExtend scene', JSON.stringify({ elements, instances, geometries, ...scene }));
        self.postMessage({ progress: { percent: 96, key: 'view.prepare', phase: 'encode', bytesRead: total } });
      },
    });
    const { Program } = await getAssemblyExports(getConfig().mainAssemblyName);
    self.postMessage({ progress: { percent: 5, key: 'view.check', phase: 'decode' } });
    const output = format ? '/result/model' + suffix : '/viewer.html';
    if (format) {
      fs.mkdir('/result');
      storage = await createResultStorage(fs, output, scratchDirectory, 1);
    }
    const selectedPaths = extension === '.nwl' ? files.map(item => `${root}/${item.path}`) : [];
    const diagnostics = Program.Write(`${root}/${path}`, format ?? 'html', output, selectedPaths, faroFolder);
    const { node } = fs.lookupPath(output);
    if (format) {
      const name = source.slice(0, source.length - extension.length) + suffix;
      const stored = await storage?.result(name);
      const file = stored ?? new File([node.contents.subarray(0, node.usedBytes)], name);
      result = { file, storedLocally: Boolean(stored), diagnostics, missingFiles: scene.missingFiles };
    } else result = { ...scene, html: viewerPage(node.contents.subarray(0, node.usedBytes)) };
  } catch (error) {
    const detail = error?.message;
    const key = outOfMemory || memoryError.test(detail ?? '') ? 'view.memory'
      : scene.missingFiles && detail === 'view.noGeometry' ? 'view.missingFiles'
      : localizedErrors.has(detail) ? detail : !detail && 'processFailed';
    result = { ...(key ? { localized: { key } } : { error: detail }), missingFiles: scene.missingFiles || key === 'view.missingFiles' };
  } finally {
    storage?.close();
    console.error = logError;
  }
  self.postMessage(result);
};
