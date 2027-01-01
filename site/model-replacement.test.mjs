import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

// Runs site.js with a page and workers made of stubs. The device takes the fast reader for a small RVT.
const workers = [];
const startedWith = [];

class FakeWorker {
  constructor(url) {
    this.name = url.pathname.split('/').at(-1);
    startedWith.push({ name: this.name, running: workers.filter(worker => !worker.terminated).map(worker => worker.name) });
    workers.push(this);
  }
  postMessage() {
    // A paged read shows the model first, and its reader never finishes the properties.
    const data = this.name === 'reader.js' ? { triangles: 1 }
      : this.name === 'mesh-pages-worker.js' ? { files: {}, pages: 1 } : { html: new Blob(['model']) };
    queueMicrotask(() => this.onmessage?.({ data }));
  }
  terminate() { this.terminated = true; }
}

class Element extends EventTarget {
  dataset = {};
  classList = { add() {}, remove() {} };
  style = { setProperty() {} };
  contentWindow = { postMessage() {} };
  querySelector() { return new Element(); }
  cloneNode() { return new Element(); }
  setAttribute() {}
  removeAttribute() {}
  toggleAttribute() {}
  remove() {}
  focus() {}
  getBoundingClientRect() {}
  // The viewer page of a staged frame reports that it is ready.
  after(frame) {
    queueMicrotask(() => window.dispatchEvent(Object.assign(new Event('message'),
      { source: frame.contentWindow, origin: 'null', data: { type: 'ioviewer-page-ready' } })));
  }
}

const elements = new Map();
const element = selector => elements.get(selector) ?? elements.set(selector, new Element()).get(selector);
for (const [name, value] of Object.entries({
  window: new EventTarget(),
  document: Object.assign(new EventTarget(), { querySelector: element }),
  navigator: { deviceMemory: 8, hardwareConcurrency: 8 },
  crossOriginIsolated: true,
  Worker: FakeWorker,
})) Object.defineProperty(globalThis, name, { configurable: true, value });

const stubs = {
  './i18n.js': `export const lang = 'en', message = key => ({ key }), t = key => key, formatNumber = String,
    localize = value => value?.key ?? value ?? '', setupLanguage = () => {};`,
  './operations.js': `export const isModelSelectionLocked = () => false, selectModelFile = () => {}, sourceGeometryWorkers = 0;`,
  './reader-profile.js': `export const fastReader = './fast-reader.js', fallbackReader = undefined, threaded = false;`,
  './scratch-directory.js': `export const cleanAbandonedScratch = () => {}, disposeScratch = async scratch => scratch?.reader?.terminate(),
    createScratch = async () => ({ directory: { removeEntry: async () => {} } });`,
};
registerHooks({
  resolve(specifier, context, next) {
    return Object.hasOwn(stubs, specifier)
      ? { url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`, shortCircuit: true }
      : next(specifier, context);
  },
});
await import('./wwwroot/site.js');

async function open(name, size) {
  const cancel = element('#cancel');
  cancel.hidden = false;
  document.dispatchEvent(Object.assign(new Event('model-file-selected'), { detail: { file: { name, size } } }));
  for (let i = 0; i < 100 && !cancel.hidden; i++) await delay(10);
  assert.equal(cancel.hidden, true, `${name} did not open: ${element('#status').textContent}`);
}

const large = 60 * 1024 * 1024;
for (const [name, reader] of [['small.rvt', 'fast-reader.js'], ['drawing.dwg', 'scene-reader.js']]) {
  test(`${name} replaces a model whose properties are pending only after its reader has stopped`, async t => {
    t.mock.method(console, 'warn', () => {}); // The stopped properties are reported there.
    await open('large.rvt', large);
    const shown = workers.findLast(worker => worker.name === 'reader.js');
    assert(!shown.terminated, 'The properties of the shown model are pending.');
    startedWith.length = 0;
    await open(name, 1024);
    assert.deepEqual(startedWith, [{ name: reader, running: [] }]);
    assert(shown.terminated);
  });
}
