import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const sourceProject = fileURLToPath(new URL('../IOExtend.Web.csproj', import.meta.url));
const operationsProject = fileURLToPath(new URL('../operations/IOExtend.Operations.csproj', import.meta.url));

const scene = { source: sourceProject, target: 'PrepareRvtAotProfile', profileName: 'rvtio-scene.aotprofile' };
const operations = { source: operationsProject, target: 'PrepareOperationsAotProfile', profileName: 'rvtio-operations.aotprofile' };

function fixture(t, { source, target, profileName }) {
  const root = mkdtempSync(join(tmpdir(), 'ioextend-aot-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkout = join(root, 'checkout,with comma');
  const project = join(checkout, 'project', 'IOExtend.csproj');
  const profileDir = join(dirname(project), 'aot');
  const output = join(root, 'obj');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(output);
  copyFileSync(source, project);
  const profile = join(profileDir, profileName);
  const bitcode = join(output, 'aot-instances.dll.bc');
  const cache = join(output, 'aot_compiler_cache.json');
  const run = (...properties) => spawnSync('dotnet', [
    'msbuild', project, '-nologo', '-verbosity:quiet', '-t:' + target,
    '-getItem:MonoAOTCompilerDefaultAotArguments', '-p:_WasmShouldAOT=true',
    '-p:WasmDedup=false', '-p:DowngradeSource=', '-p:_WasmIntermediateOutputPath=' + output + sep, ...properties,
  ], { encoding: 'utf8' });
  const aotArguments = (...properties) => {
    const result = run(...properties);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout).Items.MonoAOTCompilerDefaultAotArguments.map(item => item.Identity);
  };
  return { profile, bitcode, cache, output, run, aotArguments };
}

for (const config of [scene, operations]) {
  const { target, profileName } = config;

  test(`${target} stages the profile and invalidates AOT outputs only when the profile changes`, t => {
    const { profile, bitcode, cache, output, aotArguments } = fixture(t, config);
    const stagedProfile = join(output, 'aot-in', profileName);
    writeFileSync(profile, 'one');
    assert.deepEqual(aotArguments(), ['profile=' + profileName]);
    assert.equal(readFileSync(stagedProfile, 'utf8'), 'one');

    writeFileSync(bitcode, 'previous bitcode');
    writeFileSync(cache, '{}');
    assert.deepEqual(aotArguments(), ['profile=' + profileName]);
    assert.equal(existsSync(bitcode), true);
    assert.equal(existsSync(cache), true);

    const { atime, mtime } = statSync(profile);
    writeFileSync(profile, 'two');
    utimesSync(profile, atime, mtime);
    assert.deepEqual(aotArguments(), ['profile=' + profileName]);
    assert.equal(readFileSync(stagedProfile, 'utf8'), 'two');
    assert.equal(existsSync(bitcode), false);
    assert.equal(existsSync(cache), false);
  });

  test(`${target} invalidates AOT outputs when profiling is disabled and re-enabled`, t => {
    const { profile, bitcode, cache, aotArguments } = fixture(t, config);
    writeFileSync(profile, 'one');
    assert.deepEqual(aotArguments(), ['profile=' + profileName]);

    writeFileSync(bitcode, 'profiled bitcode');
    writeFileSync(cache, '{}');
    assert.deepEqual(aotArguments('-p:IOExtendAotProfile=false'), []);
    assert.equal(existsSync(bitcode), false);
    assert.equal(existsSync(cache), false);

    writeFileSync(bitcode, 'unprofiled bitcode');
    writeFileSync(cache, '{}');
    assert.deepEqual(aotArguments(), ['profile=' + profileName]);
    assert.equal(existsSync(bitcode), false);
    assert.equal(existsSync(cache), false);
  });

  test(`${target} reports a missing enabled profile and permits a build with profiling disabled`, t => {
    const { run, aotArguments } = fixture(t, config);
    const result = run();
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, new RegExp(profileName.replace('.', '\\.')));
    assert.deepEqual(aotArguments('-p:IOExtendAotProfile=false'), []);
  });
}
