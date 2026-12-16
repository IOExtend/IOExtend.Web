// node record.mjs [--ifc] <publish>/wwwroot <out.aotprofile> model.rvt [model.rvt ...]
// Reads each model once in the profiler build and writes the AOT profile with only
// the records the AOT compiler uses from it (generic instances). With --ifc it also
// exports each model to IFC, as the operations worker does.
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
const ifc = argv[0] === '--ifc';
const [root, out, ...models] = ifc ? argv.slice(1) : argv;
if (!root || !out || models.length === 0) {
  console.error('usage: node record.mjs [--ifc] <publish>/wwwroot <out.aotprofile> model.rvt [model.rvt ...]');
  process.exit(2);
}

let profile = null;
const log = console.log.bind(console);
console.log = (...args) => {
  const line = args.join(' ');
  if (line.startsWith('AOTPROFILE:')) profile = Buffer.from(line.slice(11), 'base64');
  else log(...args);
};

const { dotnet } = await import(pathToFileURL(resolve(root, '_framework/dotnet.js')).href);
const rt = await dotnet
  .withConfig({ aotProfilerOptions: { writeAt: 'Entry::WriteAotProfile', sendTo: 'Entry::SendAotProfile' } })
  .create();
const exports = await rt.getAssemblyExports(rt.getConfig().mainAssemblyName);
for (const file of models) {
  const data = readFileSync(file);
  let started = performance.now();
  log(exports.Entry.Read(data, basename(file)), `(${Math.round(performance.now() - started)} ms)`);
  if (!ifc) continue;
  started = performance.now();
  log(exports.Entry.ExportIfc(data, basename(file)), `(${Math.round(performance.now() - started)} ms)`);
}
exports.Entry.WriteAotProfile();
if (!profile) { console.error('The profiler sent no data.'); process.exit(1); }
const kept = genericOnly(profile);
writeFileSync(out, kept.data);
log(`${out}: ${kept.methods} of ${kept.total} methods kept, ${kept.data.length} bytes`);
process.exit(0);

// Profile format (mono/mini/aot-compiler.c, load_profile_file): "AOTPROFILE", int32 version,
// then records [byte type][int32 id][payload] up to a record of type 0. Strings are int32 length + UTF-8.
// The AOT compiler only takes generic instances from a profile, so plain methods are dropped.
function genericOnly(d) {
  const IMAGE = 1, TYPE = 2, GINST = 3, METHOD = 4;
  let p = 14;
  const i32 = () => { const v = d.readInt32LE(p); p += 4; return v; };
  const str = () => { const n = i32(); p += n; };
  const parts = [d.subarray(0, 14)];
  const generic = new Map();
  let total = 0, methods = 0;
  for (;;) {
    const start = p, type = d[p++];
    i32();
    if (type === 0) { parts.push(d.subarray(start, p)); break; }
    if (type === IMAGE) { str(); str(); }
    else if (type === GINST) { for (let n = i32(); n > 0; n--) i32(); }
    else if (type === TYPE) {
      const id = d.readInt32LE(start + 1);
      p++; i32(); const ginst = i32(); str();
      generic.set(id, ginst !== -1);
    } else if (type === METHOD) {
      const cls = i32(), ginst = i32(); i32(); str(); str();
      total++;
      if (ginst === -1 && !generic.get(cls)) continue;
      methods++;
    } else throw new Error(`Unknown profile record ${type} at byte ${start}`);
    parts.push(d.subarray(start, p));
  }
  return { data: Buffer.concat(parts), methods, total };
}
