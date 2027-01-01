import { t } from './i18n.js';

const rvt = 'RvtIO.Cli';
const nwc = 'NwcIO.Cli';
const positional = (input, output) => [input, output];
const flag = option => (input, output) => [input, option, output];
const navisFlag = option => (input, output) => [input, '-', option, output];
const option = value => (input, output) => [input, output, value];

const revit = [
  ['ifc', 'format.ifc', '.ifc', rvt, positional],
  ['ifc-parameters', 'format.ifcParameters', '.parameters.ifc', rvt, option('--ifc-revit-parameters')],
  ['compact', 'format.compact', '.compact.json', rvt, flag('--compact-json')],
  ['full', 'format.full', '.full.json', rvt, flag('--full-json')],
  ['scene', 'format.scene', '.scene.json', rvt, flag('--scene')],
  ['glb', 'format.glb', '.glb', 'RevitScene', positional],
  ['obj', 'format.obj', '.obj', 'RevitScene', positional],
  ['html', 'format.html', '.html', 'RevitScene', positional],
];
const project = [
  ['nwc', 'format.nwc', '.nwc', 'RvtIO.Nwc', option('--native')],
  ['pdf-plan', 'format.pdfPlan', '.plan.pdf', rvt, (input, output) => ['print', input, output], true],
  ['pdf', 'format.pdf', '.pdf', rvt, (input, output) => ['print', input, output, '--all-sheets'], true],
  ['pdf-views', 'format.pdfViews', '.views.pdf', rvt, (input, output) => ['print', input, output, '--all-views'], true],
  ['sheets', 'format.sheets', '.sheets.json', rvt, (input, output) => ['sheets', input, output], true],
];
const navisworks = [
  ['ifc', 'format.ifc', '.ifc', nwc, positional],
  ['ifc4', 'format.ifc4', '.ifc4.ifc', nwc, (input, output) => [input, output, '--ifc-schema', 'IFC4']],
  ['glb', 'format.glb', '.glb', nwc, positional],
  ['obj', 'format.obj', '.obj', nwc, positional],
  ['json', 'format.json', '.json', nwc, positional],
  ['scene', 'format.scene', '.scene.json', nwc, navisFlag('--scene')],
  ['html', 'format.html', '.html', 'NwcScene', positional],
  ['html-native', 'format.htmlLegacy', '.navisworks.html', nwc, navisFlag('--html-viewer'), true],
  ['nwc', 'format.nwc', '.export.nwc', nwc, positional, true],
  ['viewpoints-bcf', 'format.viewpointsBcf', '.viewpoints.bcfzip', nwc, navisFlag('--viewpoints-bcf'), true],
  ['viewpoints-xml', 'format.viewpointsXml', '.viewpoints.xml', nwc, navisFlag('--viewpoints-xml'), true],
  ['sets', 'format.sets', '.sets.xml', nwc, navisFlag('--sets-xml'), true],
  ['grids', 'format.grids', '.grids.xml', nwc, navisFlag('--export-grids'), true],
  ['schedule-csv', 'format.scheduleCsv', '.timeliner.csv', nwc, navisFlag('--timeliner-csv'), true],
  ['schedule-xml', 'format.scheduleXml', '.timeliner.xml', nwc, navisFlag('--timeliner-xml'), true],
  ['msproject', 'format.msproject', '.project.xml', nwc, navisFlag('--timeliner-msproject'), true],
  ['primavera', 'format.primavera', '.xer', nwc, navisFlag('--timeliner-primavera'), true],
  ['clash-bcf', 'format.clashBcf', '.clashes.bcfzip', nwc, navisFlag('--clash-bcf'), true],
  ['clash-xml', 'format.clashXml', '.clashes.xml', nwc, navisFlag('--clash-xml'), true],
  ['clash-html', 'format.clashHtml', '.clashes.html', nwc, navisFlag('--clash-html'), true],
];
// The scene-reader bundle writes these formats; the id tells it which one.
const scene = [
  ['glb', 'format.glb', '.glb', 'SceneReader'],
  ['obj', 'format.obj', '.obj', 'SceneReader'],
  ['scene', 'format.scene', '.scene.json', 'SceneReader'],
  ['html', 'format.html', '.html', 'SceneReader'],
];
const drawing = [['dxf', 'format.dxf', '.dxf', 'SceneReader'], ...scene];
const tekla = [
  ['ifc', 'format.ifc', '.ifc', 'SceneReader'],
  ['full', 'format.full', '.full.json', 'SceneReader'],
  ...scene,
];
// NwcIO writes only a summary of an assembly as JSON, without its tree and properties.
const assembly = [
  ['ifc', 'format.ifc', '.ifc', 'SceneReader'],
  ['ifc4', 'format.ifc4', '.ifc4.ifc', 'SceneReader'],
  ...scene,
];
// A scene keeps no colours of the points, so a cloud is not offered as GLB or OBJ.
const points = [
  ...['las', 'laz', 'e57', 'ply', 'pcd', 'xyz', 'pts'].map(id => [id, `format.${id}`, `.${id}`, 'SceneReader']),
  ...scene.filter(([id]) => id === 'scene' || id === 'html'),
];

export const extensionOf = name => name.match(/\.[^.]+$/)?.[0].toLowerCase() ?? '';

export function exportFormats(name, faroFolder = false) {
  const extension = extensionOf(name);
  const choices = faroFolder ? points : extension === '.rvt' ? [...revit, ...project] : extension === '.rfa' ? revit
    : ['.nwc', '.nwd'].includes(extension) ? navisworks : canView(name) ? sceneFormats(name, extension) : [];
  return choices.map(([id, titleKey, suffix, tool, args, optional = false]) =>
    ({ id, titleKey, get title() { return t(titleKey); }, suffix, tool, args, optional }));
}

function sceneFormats(name, extension) {
  if (datasetFiles.has(name.toLowerCase())) return points;
  const choices = extension === '.dwg' ? drawing : extension === '.db1' ? tekla
    : ['.nwf', '.nwl'].includes(extension) ? assembly
    : ['.ifc', '.ifczip', '.pln', '.pla', '.bpn', '.glb', '.obj', '.json'].includes(extension) ? scene : points;
  return choices.filter(([, , suffix]) => extensionOf(suffix) !== extension);
}

export function isRevit(name) {
  return ['.rvt', '.rfa'].includes(extensionOf(name));
}

// The start screen in index.html lists the same formats.
export const viewerFormats = [
  '.rvt', '.rfa', '.nwc', '.nwd', '.nwf', '.nwl', '.ifc', '.ifczip', '.dwg', '.db1', '.pln', '.pla', '.bpn',
  '.rcp', '.rcs', '.e57', '.las', '.laz', '.pcd', '.ply', '.pts', '.ptx', '.ptg', '.xyz', '.asc', '.csv', '.lgs', '.lgsx',
  '.fls', '.srf', '.smf', '.c3db', '.sbf', '.pnts', '.bin', '.glb', '.obj', '.json',
];
// These files only point at the data beside them.
const folderFormats = new Set(['.nwf', '.nwl', '.rcp', '.srf', '.smf', '.c3db', '.sbf']);
const datasetFiles = new Set(['cloud.js', 'metadata.json', 'ept.json', 'tileset.json']);
// Project folders hold such files for other purposes too.
const commonFormats = new Set(['.json', '.csv', '.asc', '.bin']);

const nameOf = path => path.slice(path.lastIndexOf('/') + 1);
const folderOf = path => path.slice(0, path.lastIndexOf('/') + 1);

function isCompanion(path, project, includeTiles) {
  const folder = folderOf(project);
  if (!path.startsWith(folder)) return false;
  const relative = path.slice(folder.length);
  const extension = extensionOf(path);
  switch (nameOf(project)) {
    case 'tileset.json': return !includeTiles && (extension === '.pnts' || extension === '.glb');
    case 'ept.json': return /^ept-(data|hierarchy|sources)\//.test(relative);
    case 'cloud.js': return extension === '.bin';
    case 'metadata.json': return relative === 'octree.bin' || relative === 'hierarchy.bin';
  }
  switch (extensionOf(project)) {
    case '.nwf': return extension === '.nwc' || extension === '.nwd';
    case '.rcp': return extension === '.rcs';
    case '.srf':
    case '.smf': return path.startsWith(`${project}.data/`);
    case '.db1': return ['.ifc', '.ifczip', '.dwg'].includes(extension);
    case '.fls': return path.startsWith(`${project}/`);
    default: return false;
  }
}

export const canView = name => viewerFormats.includes(extensionOf(name)) || datasetFiles.has(name.toLowerCase());
export const needsFolder = name => folderFormats.has(extensionOf(name)) || datasetFiles.has(name.toLowerCase());
// The main reader keeps such a model on disk instead of in memory (LargeNavisworksBytes in Program.cs).
export const isLargeNavisworks = ({ name, size }) => ['.nwc', '.nwd'].includes(extensionOf(name)) && size >= 32 * 1024 * 1024;
export const usesMainReader = file => isRevit(file.name) || extensionOf(file.name) === '.nwc' || isLargeNavisworks(file);

/**
 * Finds what to open among `{ file, path }` items: the projects that join other files and the models beside them, or else
 * every model. With `wanted` it finds the files of that name.
 */
export function findModels(items, { wanted, includeTiles = false } = {}) {
  if (wanted) {
    const isWanted = ({ file }) => file.name === wanted;
    // A tileset can lie in many subfolders under one name, and only its root is a model.
    const models = findModels(items).filter(isWanted);
    return models.length ? models : items.filter(isWanted);
  }
  const paths = new Set(items.map(({ path }) => path.toLowerCase()));
  // Tekla keeps a profile library beside every model.
  const isTekla = path => extensionOf(path) === '.db1' && nameOf(path).toLowerCase() !== 'xslib.db1';
  const datasets = items.filter(({ path }) => {
    const name = nameOf(path).toLowerCase();
    return isTekla(path) || datasetFiles.has(name) && (name !== 'metadata.json' || paths.has(folderOf(path).toLowerCase() + 'octree.bin'));
  });
  // Nested tilesets can be dependencies or independent models. Keep the default list on the roots.
  const roots = datasets.filter(({ path }) => {
    const name = nameOf(path).toLowerCase();
    return (name === 'tileset.json' ? includeTiles : !isTekla(path)) || !datasets.some(other =>
      name === nameOf(other.path).toLowerCase() &&
      folderOf(path) !== folderOf(other.path) && path.startsWith(folderOf(other.path)));
  });
  // A FARO scan is a folder, so its own path is opened.
  const scans = items.map(({ path }) => path.match(/^(.+)\/Scans\/1\/Params$/i)?.[1]).filter(Boolean)
    .map(path => ({ file: new File([], nameOf(path)), path, faroFolder: true }));
  // PinPoint keeps earlier versions of a project in its data folder.
  const joined = items.filter(({ path }) => folderFormats.has(extensionOf(path)) && !/\.s[mr]f\.data\//i.test(path));
  const projects = [...joined, ...roots, ...scans];
  const models = items.filter(({ path }) => {
    const lower = path.toLowerCase();
    // A BPN remains a model unless its PLN is selected in the same directory.
    return canView(nameOf(path)) && !(lower.endsWith('.bpn') && paths.has(lower.slice(0, -4) + '.pln'));
  });
  if (projects.length) {
    const projectPaths = projects.map(({ path }) => path.toLowerCase());
    const manifests = new Set([...joined, ...datasets, ...scans].map(({ path }) => path));
    return [...projects, ...models.filter(({ path }) => {
      const lower = path.toLowerCase();
      return !manifests.has(path) && nameOf(lower) !== 'xslib.db1' && !/\.s[mr]f\.data\//.test(lower)
        && extensionOf(lower) !== '.asc'
        && !projectPaths.some(project => isCompanion(lower, project, includeTiles));
    })];
  }

  const own = models.filter(({ path }) => !commonFormats.has(extensionOf(path)));
  return own.length ? own : models;
}
