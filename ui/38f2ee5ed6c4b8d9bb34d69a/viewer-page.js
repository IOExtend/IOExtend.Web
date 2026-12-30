import { viewerTheme } from './viewer-theme.js';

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
</script>`;

export function viewerPage(bytes) {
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
