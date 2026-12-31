import { createRequire } from 'node:module';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { viewerSettings, viewerTheme } from './wwwroot/viewer-theme.js';

const viewer = resolve(process.argv[2], 'src/IOViewer/Viewer');
const { build } = createRequire(resolve(viewer, 'package.json'))('esbuild');
const output = name => new URL('./wwwroot/' + name, import.meta.url);

const [{ outputFiles }, { outputFiles: storage }, css] = await Promise.all([
  build({
    stdin: {
      contents: await readFile(new URL('./paged-frame.js', import.meta.url), 'utf8'),
      resolveDir: viewer,
      sourcefile: 'paged-frame.js',
    },
    alias: {
      '#element-properties': fileURLToPath(output('element-properties.js')),
      '#complete-view': fileURLToPath(new URL('./complete-view.js', import.meta.url)),
    },
    bundle: true, minify: true, format: 'esm', write: false,
  }),
  build({
    entryPoints: [resolve(viewer, 'src/stream/meshStorage.js')],
    bundle: true, minify: true, format: 'esm', write: false,
  }),
  readFile(resolve(viewer, 'styles/viewer.css'), 'utf8'),
]);

const html = `<!doctype html>
<html lang="ru">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src blob: data:; base-uri 'none'; form-action 'none'">
<title>IOViewer</title>
<style>${css.replace(/<\/style/gi, '<\\/style')}
${viewerTheme}
#stream-controls { position: absolute; inset: 14px 0 auto; display: flex; justify-content: center; gap: 6px; }
#stream-controls > * { background: var(--panel); color: var(--text); border: 1px solid var(--border); border-radius: 4px; padding: 6px 10px; }
#stream-controls > button { pointer-events: auto; cursor: pointer; }
/* Loading statistics stay a caption above the element count instead of a panel over the scene. */
#stream-controls > span:not([id]) { position: fixed; right: 14px; bottom: 27px; padding: 0; border: 0; background: none; color: var(--viewport-text, #94a3b8); font-size: 11px; }
@media (max-width: 1060px) { #stream-controls > span:not([id]) { display: none; } }
</style>
<canvas id="ioviewer-canvas" aria-label="3D-модель"></canvas>
<div id="ioviewer-ui">
  <div id="stream-controls">
    <button type="button" id="fit">Показать модель целиком</button>
    <button type="button" id="retry" hidden>Повторить загрузку</button>
  </div>
  <div id="ioviewer-message" role="alert" hidden></div>
  <div id="ioviewer-status"></div>
</div>
${viewerSettings}
<script type="module">${outputFiles[0].text.replace(/<\/script/gi, '<\\/script')}</script>
</html>
`;

await Promise.all([
  writeFile(output('paged-viewer.html'), html),
  writeFile(output('paged-storage.js'), storage[0].text),
]);
