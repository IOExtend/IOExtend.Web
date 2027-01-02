import { openMeshPackage } from './src/stream/meshSource.js';
import { readProperties } from '#element-properties';
import { completeView } from '#complete-view';

window.addEventListener('dragenter', event => {
  if (event.dataTransfer.types.includes('Files')) parent.postMessage({ type: 'ioviewer-drag' }, '*');
});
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

function request(type, reply) {
  return new Promise(resolve => {
    function receive(event) {
      if (event.source !== parent || event.data?.type !== reply) return;
      window.removeEventListener('message', receive);
      resolve(event.data);
    }
    window.addEventListener('message', receive);
    parent.postMessage({ type }, '*');
  });
}

const { files } = await request('ioviewer-page-request', 'ioviewer-pages');

// The reader may still be writing the properties when the model appears. The panel waits for them.
let properties;
globalThis.IOVIEWER_LOAD_PROPERTIES = async (id, signal) => {
  properties ??= request('ioviewer-properties-request', 'ioviewer-properties');
  const source = await properties;
  signal.throwIfAborted();
  if (!source.file) throw new Error('The element properties are not available.');
  return readProperties(source, id, signal);
};

try {
  globalThis.IOVIEWER_MESH_SOURCE = await openMeshPackage(name => files[name]);
  await import('./src/stream/meshLod.js');
  const view = globalThis.__ioviewerMeshLod;
  if (!view) throw new Error(document.querySelector('#ioviewer-message').textContent || 'WebGL недоступен.');
  await view.ready;
  await completeView(() => {
    const message = document.querySelector('#ioviewer-message');
    if (!message.hidden) throw new Error(message.textContent);
    return view.stats();
  }, () => new Promise(resolve => requestAnimationFrame(resolve)));
  parent.postMessage({ type: 'ioviewer-page-ready' }, '*');
} catch (error) {
  parent.postMessage({ type: 'ioviewer-page-error', error: error.message }, '*');
}
