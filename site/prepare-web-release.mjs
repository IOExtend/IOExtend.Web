import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { downgradeProfiles } from './wwwroot/revit-versions.js';

const [destination, ...arguments_] = process.argv.slice(2);
const fallbackSource = arguments_[0] && !arguments_[0].startsWith('--') ? arguments_.shift() : undefined;
let fastSource;
if (arguments_[0] === '--fast-reader' && arguments_.length === 2) {
  fastSource = arguments_[1];
  arguments_.length = 0;
}
if (!destination || arguments_.length)
  throw new Error('Usage: node prepare-web-release.mjs <published-wwwroot> [single-threaded-wwwroot] [--fast-reader <fast-wwwroot>]');
const root = resolve(destination);
const template = await readFile(new URL('./wwwroot/index.html', import.meta.url), 'utf8');
const entries = [
  'site.css', 'operations.css', 'site.js', 'operations.js', 'i18n.js', 'locale.js', 'translations.js',
  'formats.js', 'reader.js', 'reader-host.js', 'reader-profile.js', 'input-reader.js', 'read-ahead.js', 'read-ahead-worker.js', 'scratch-writer.js', 'scratch-writer-worker.js', 'reader-scratch.js', 'element-properties.js', 'relaxed-gc.js', 'native-aot-gc.js', 'viewer-theme.js',
  'viewer-page.js', 'dropped-files.js', 'scene-reader.js', 'mount-files.js',
  'partition-inflate.js', 'partition-inflate-worker.js',
  'export-worker.js', 'downgrade-worker.js', 'operation-worker.js', 'operation-result-storage.js', 'scratch-directory.js',
  'revit-versions.js', ...downgradeProfiles.map(year => `profiles/${year}.rvt`),
  'brand/avatar.png', 'brand/banner.png', 'brand/voxel-building.png',
];
const paged = ['mesh-pages-worker.js', 'paged-storage.js', 'paged-viewer.html'];
const geometryPoolAssets = ['geometry-pool.js', 'geometry-decode-worker.js', 'geometry-decoder.js', 'geometry-reader-decoder.js'];
const geometryPoolPresent = await Promise.all(geometryPoolAssets.map(file => readFile(join(root, file)).then(() => true, error => {
  if (error.code === 'ENOENT') return false;
  throw error;
})));
const withGeometryPool = geometryPoolPresent.every(Boolean);
if (geometryPoolPresent.some(Boolean) && !withGeometryPool)
  throw new Error('The Revit geometry pool and both decoder entry points must be published together.');
if (withGeometryPool) entries.push(...geometryPoolAssets);
const parallelProfile = /^export \* as decoders from '\.\/reader-decoders\.js';?$/m;
if (parallelProfile.test(await readFile(join(root, 'reader-profile.js'), 'utf8'))) entries.push('reader-decoders.js');
const gzipAssets = ['compress-worker.js', 'downgrade-gzip-pool.mjs', 'compress-member.wasm']
  .map(file => 'parallel-gzip/' + file);
const gzipPresent = await Promise.all(gzipAssets.map(file => readFile(join(root, file)).then(() => true, error => {
  if (error.code === 'ENOENT') return false;
  throw error;
})));
if (gzipPresent.some(Boolean)) {
  if (!gzipPresent.every(Boolean)) throw new Error('The parallel gzip worker and its WASM module must be published together.');
  entries.push(...gzipAssets);
}
const recordAssets = ['downgrade-record-worker.js', 'downgrade-record-pool.js'];
const recordPresent = await Promise.all(recordAssets.map(file => readFile(join(root, file)).then(() => true, error => {
  if (error.code === 'ENOENT') return false;
  throw error;
})));
const withRecordWorkers = recordPresent.every(Boolean);
if (recordPresent.some(Boolean) && !withRecordWorkers)
  throw new Error('Both RVT record worker assets must be published together.');
if (withRecordWorkers) entries.push(...recordAssets);
const optional = await Promise.all(paged.map(file => readFile(join(root, file)).catch(error => {
  if (error.code === 'ENOENT') return null;
  throw error;
})));
if (optional.some((bytes, i) => i > 0 && Boolean(bytes) !== Boolean(optional[1])))
  throw new Error('The paged viewer and its storage module must be published together.');
if (optional[1]) {
  entries.push(...paged);
  const overviewWorker = 'mesh-overview-worker.js';
  if (await readFile(join(root, overviewWorker)).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  })) entries.push(overviewWorker);
}

const runtimeImport = /from '\.\.\/\.\.\/_framework\/((?:[0-9a-f]{24}\/dotnet|dotnet\.[0-9a-f]{24})\.js)'/;
const runtimeImports = {
  'reader.js': './_framework/dotnet.js',
  'export-worker.js': './model-export/_framework/dotnet.js',
  'scene-reader.js': './scene-reader/_framework/dotnet.js',
  ...(withGeometryPool ? {
    'geometry-decoder.js': './model-export/_framework/dotnet.js',
    'geometry-reader-decoder.js': './_framework/dotnet.js',
  } : {}),
  'downgrade-worker.js': './revit-downgrade/_framework/dotnet.js',
  ...(withRecordWorkers ? { 'downgrade-record-worker.js': './revit-downgrade/_framework/dotnet.js' } : {}),
};
const loaders = new Map();
if (/^export const nativeAot = true;?$/m.test(await readFile(join(root, 'reader-profile.js'), 'utf8')))
  loaders.set('./_framework/dotnet.js', await versionNativeReader());
for (const specifier of new Set(Object.values(runtimeImports))) {
  if (loaders.has(specifier)) continue;
  const name = specifier.slice(2);
  const bytes = await readFile(join(root, name)).catch(error => {
    if (error.code === 'ENOENT' && name.includes('/_framework/')) return null;
    throw error;
  });
  if (!bytes) {
    loaders.set(specifier, name);
    continue;
  }
  const fingerprint = createHash('sha256').update(bytes).digest('hex').slice(0, 24);
  const versioned = name.replace(/\.js$/, `.${fingerprint}.js`);
  await writeAsset(join(root, versioned), bytes);
  loaders.set(specifier, versioned);
}
const assets = new Map(await Promise.all(entries.map(async name => {
  const filename = join(root, name);
  const runtime = runtimeImports[name];
  if (!runtime) return [name, await readFile(filename)];
  const source = await readFile(filename, 'utf8');
  const specifier = `'${runtime}'`;
  if (!source.includes(specifier)) throw new Error(`Expected the runtime import in ${name}.`);
  return [name, Buffer.from(source.replaceAll(specifier, `'../../${loaders.get(runtime)}'`))];
})));

let profile = assets.get('reader-profile.js').toString('utf8');
if (/^export const threaded = true;?$/m.test(profile)) {
  const fallback = await installFallback(fallbackSource);
  profile += "\nexport const fallbackReader = '" + fallback + "'\n";
}
if (fastSource) {
  if (!optional[1]) throw new Error('The fast reader requires the paged fallback.');
  const fast = await installFastReader(fastSource);
  profile += "\nexport const fastReader = '" + fast + "'\n";
}
if (fastSource || withRecordWorkers || withGeometryPool) {
  const isolation = await readFile(new URL('./wwwroot/thread-isolation.js', import.meta.url));
  await writeAsset(join(root, 'thread-isolation.js'), isolation);
}
if (withRecordWorkers) profile += '\nexport const recordWorkers = true;\n';
if (withGeometryPool) profile += '\nexport const parallelSourceGeometry = true;\n';
assets.set('reader-profile.js', Buffer.from(profile));

const digest = createHash('sha256').update(template);
for (const [name, bytes] of assets) {
  digest.update(`${name}\0${bytes.length}\0`).update(bytes);
}
const revision = `ui/${digest.digest('hex').slice(0, 24)}`;
const html = template.replace(/(href|src)="\.\/([^"]+)"/g, (_, attribute, name) => {
  if (!assets.has(name)) throw new Error(`Missing release asset: ${name}`);
  return `${attribute}="./${revision}/${name}"`;
});

// The files of this runtime import each other by fixed names, so their folder carries the fingerprint.
async function versionNativeReader() {
  const framework = join(root, '_framework');
  const found = await readdir(framework, { withFileTypes: true });
  const names = found.filter(entry => entry.isFile()).map(entry => entry.name).sort();
  if (!names.length) {
    // The operations are added to a site that is prepared already, and prepared again.
    const versions = found.filter(entry => /^[0-9a-f]{24}$/.test(entry.name));
    if (versions.length !== 1) throw new Error('Expected one version of the native reader.');
    return `_framework/${versions[0].name}/dotnet.js`;
  }
  const files = await Promise.all(names.map(async name => [name, await readFile(join(framework, name))]));
  const hash = createHash('sha256');
  for (const [name, bytes] of files) hash.update(`${name}\0${bytes.length}\0`).update(bytes);
  const directory = '_framework/' + hash.digest('hex').slice(0, 24);
  await mkdir(join(root, directory), { recursive: true });
  for (const [name, bytes] of files) {
    await rename(join(framework, name), join(root, directory, name));
    await writeAsset(join(root, directory, name), bytes);
  }
  return directory + '/dotnet.js';
}

async function writeAsset(path, bytes) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes);
  if (/\.(?:css|js|html|wasm)$/.test(path)) {
    await Promise.all([
      writeFile(path + '.br', brotliCompressSync(bytes)),
      writeFile(path + '.gz', gzipSync(bytes)),
    ]);
  }
}

async function readReaderModules(ui) {
  const reader = await readFile(join(ui, 'reader.js'));
  const dependencies = ['reader-host.js', 'reader-profile.js', 'viewer-theme.js'];
  if (parallelProfile.test(await readFile(join(ui, 'reader-profile.js'), 'utf8'))) dependencies.push('reader-decoders.js');
  if (reader.includes("from './input-reader.js'")) dependencies.push('input-reader.js');
  if (reader.includes("from './viewer-page.js'")) dependencies.push('viewer-page.js');
  if (reader.includes("from './read-ahead.js'")) dependencies.push('read-ahead.js', 'read-ahead-worker.js');
  if (reader.includes("from './scratch-writer.js'")) dependencies.push('scratch-writer.js', 'scratch-writer-worker.js');
  if (reader.includes("from './reader-scratch.js'")) dependencies.push('reader-scratch.js');
  if (reader.includes("from './element-properties.js'")) dependencies.push('element-properties.js');
  if (reader.includes("from './relaxed-gc.js'")) dependencies.push('relaxed-gc.js');
  if (reader.includes("from './native-aot-gc.js'")) dependencies.push('native-aot-gc.js');
  if (reader.includes("import('./partition-inflate.js')"))
    dependencies.push('partition-inflate.js', 'partition-inflate-worker.js');
  const modules = await Promise.all(dependencies.map(async name => [name, await readFile(join(ui, name))]));
  return new Map([['reader.js', reader], ...modules]);
}

async function installFastReader(source) {
  const index = await readFile(join(source, 'index.html'), 'utf8');
  const revision = index.match(/<script type="module" src="\.\/ui\/([0-9a-f]{24})\/site\.js"/)?.[1];
  if (!revision) throw new Error('The fast reader must be a prepared site release.');
  const modules = await readReaderModules(join(source, 'ui', revision));
  if (!/^export const threaded = false;?$/m.test(modules.get('reader-profile.js').toString('utf8')))
    throw new Error('The fast reader must use the single-threaded coordinator.');
  const loader = modules.get('reader.js').toString('utf8')
    .match(runtimeImport)?.[1];
  if (!loader) throw new Error('The fast reader is missing its versioned runtime import.');
  await readFile(join(source, '_framework', loader));
  const directory = 'fast-reader/' + revision;
  const ui = directory + '/ui/' + revision;
  await cp(join(source, '_framework'), join(root, directory, '_framework'), { recursive: true });
  await Promise.all([...modules].map(([name, bytes]) => writeAsset(join(root, ui, name), bytes)));
  return '../../' + ui + '/reader.js';
}

async function installFallback(source) {
  const manifest = join(root, 'fallback-reader.json');
  let configuration;
  if (source) {
    const index = await readFile(join(source, 'index.html'), 'utf8');
    const revision = index.match(/<script type="module" src="\.\/ui\/([0-9a-f]{24})\/site\.js"/)?.[1];
    if (!revision) throw new Error('The single-threaded fallback must be a prepared site release.');
    const ui = join(source, 'ui', revision);
    const profile = await readFile(join(ui, 'reader-profile.js'), 'utf8');
    if (!/^export const threaded = false;?$/m.test(profile))
      throw new Error('The fallback reader must use a single-threaded runtime.');
    const paged = await readFile(join(ui, 'mesh-pages-worker.js')).then(() => true, error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    if (paged !== Boolean(optional[1]))
      throw new Error('Publish the threaded and fallback readers with the same paging option.');
    const destination = join(root, 'fallback', revision);
    const modules = await readReaderModules(ui);
    await cp(join(source, '_framework'), join(destination, '_framework'), { recursive: true });
    await Promise.all([...modules].map(([name, bytes]) =>
      writeAsset(join(destination, 'ui', revision, name), bytes)));
    configuration = { revision, paged };
  } else {
    const contents = await readFile(manifest, 'utf8').catch(error => {
      if (error.code === 'ENOENT')
        throw new Error('A threaded site release requires a prepared single-threaded fallback.');
      throw error;
    });
    configuration = JSON.parse(contents);
  }
  const { revision, paged } = configuration;
  if (typeof revision !== 'string' || !/^[0-9a-f]{24}$/.test(revision) || paged !== Boolean(optional[1]))
    throw new Error('Invalid fallback reader configuration.');
  const directory = `fallback/${revision}`;
  const ui = `${directory}/ui/${revision}`;
  const modules = await readReaderModules(join(root, ui));
  if (paged && !modules.has('element-properties.js'))
    throw new Error('Build the fallback reader from the sources of this release.');
  const loader = modules.get('reader.js').toString('utf8')
    .match(runtimeImport)?.[1];
  if (!loader) throw new Error('The fallback reader is missing its versioned runtime import.');
  await readFile(join(root, directory, '_framework', loader));
  if (source) await writeFile(manifest, JSON.stringify(configuration));
  return `../../${ui}/reader.js`;
}

await Promise.all([...assets].map(([name, bytes]) => writeAsset(join(root, revision, name), bytes)));
const index = join(root, 'index.html');
const next = index + '.' + process.pid + '.html';
await writeAsset(next, Buffer.from(html));
await rename(next + '.br', index + '.br');
await rename(next + '.gz', index + '.gz');
await rename(next, index);
console.log(`Site release: ${revision}`);
