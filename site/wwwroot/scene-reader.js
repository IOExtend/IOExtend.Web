import { dotnet } from './scene-reader/_framework/dotnet.js';
import { extensionOf } from './formats.js';
import { mountFiles, root } from './mount-files.js';
import { viewerPage } from './viewer-page.js';

const memoryError = /could not allocate|out of memory|outofmemoryexception|cannot enlarge memory|\/eglib\/gmem\.c:\d+ <disabled>/i;
const localizedErrors = new Set(['view.noGeometry', 'view.pageFailed', 'view.rangeRead', 'view.missingFiles']);
const output = '/viewer.html';

self.onmessage = async ({ data: { files, path } }) => {
  let outOfMemory = false;
  const logError = console.error;
  console.error = (...messages) => {
    // Mono prints the reason before it stops with an opaque WebAssembly error.
    outOfMemory ||= messages.some(message => memoryError.test(String(message)));
    logError.apply(console, messages);
  };

  let scene = {};
  let result;
  try {
    const { getAssemblyExports, getConfig, Module: { FS: fs }, setModuleImports } = await dotnet.create();
    const extension = extensionOf(path);
    const size = files.find(item => item.path === path)?.file.size;
    let total = 0;
    let nextReport = 0;
    mountFiles(fs, files, length => {
      total += length;
      if (performance.now() < nextReport) return;
      nextReport = performance.now() + 250;
      // The other files of a folder are not known in advance, so the share is counted for a single file only.
      const percent = files.length === 1 ? Math.min(90, 5 + Math.floor(85 * total / size)) : 5;
      self.postMessage({ progress: { percent, key: 'view.checkBytes', completed: total / (1024 * 1024) } });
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
        self.postMessage({ progress: { percent: 96, key: 'view.prepare' } });
      },
    });
    const { Program } = await getAssemblyExports(getConfig().mainAssemblyName);
    self.postMessage({ progress: { percent: 5, key: 'view.check' } });
    Program.Open(`${root}/${path}`, output, extension === '.nwl' ? files.map(item => `${root}/${item.path}`) : []);
    const { node } = fs.lookupPath(output);
    result = { ...scene, html: viewerPage(node.contents.subarray(0, node.usedBytes)) };
  } catch (error) {
    const detail = error?.message;
    const key = outOfMemory || memoryError.test(detail ?? '') ? 'view.memory'
      : scene.missingFiles && detail === 'view.noGeometry' ? 'view.missingFiles'
      : localizedErrors.has(detail) ? detail : !detail && 'processFailed';
    result = { ...(key ? { localized: { key } } : { error: detail }), missingFiles: scene.missingFiles || key === 'view.missingFiles' };
  } finally {
    console.error = logError;
  }
  self.postMessage(result);
};
