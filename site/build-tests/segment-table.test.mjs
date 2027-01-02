import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// Builds native-aot/tests/segment-table-check.c for wasm32 with the compiler in SEGMENT_TABLE_CC (default `clang`,
// a whitespace-separated command without spaces in its paths) and runs each check. The test is skipped when the
// compiler is not installed.
const tests = fileURLToPath(new URL('../native-aot/tests/', import.meta.url));
const source = join(tests, 'segment-table-check.c');
const checks = [...readFileSync(source, 'utf8').matchAll(/^int (check_\w+)\(void\)/gm)].map(match => match[1]);

test('segment-table.c keeps the collector tables across growth', async t => {
  const [command, ...prefix] = (process.env.SEGMENT_TABLE_CC ?? 'clang').trim().split(/\s+/);
  const root = mkdtempSync(join(tmpdir(), 'ioextend-segment-table-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const wasm = join(root, 'segment-table-check.wasm');
  const build = spawnSync(command, [
    // -ffreestanding keeps the compiler from turning the fill loops into calls to memset, which nothing here defines.
    ...prefix, '-target', 'wasm32-freestanding', '-ffreestanding', '-O1', '-Wall', '-Wextra', '-Werror', '-nostdlib',
    '-Wl,--no-entry',
    `-I${join(tests, 'stubs')}`, '-o', wasm, source, ...checks.map(name => `-Wl,--export=${name}`),
  ], { encoding: 'utf8' });
  if (build.error?.code === 'ENOENT') return t.skip(`${command} is not installed; set SEGMENT_TABLE_CC to a wasm32 C compiler`);
  assert.equal(build.status, 0, build.stdout + build.stderr);
  const { instance } = await WebAssembly.instantiate(readFileSync(wasm), {});
  for (const name of checks) assert.equal(instance.exports[name](), 1, name);
});
