import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { inflatePartitionMember, planPartitionInflation } from './parallel/partition-inflate.js';

function packet(...members) {
  const header = Buffer.alloc(4 * (members.length + 1));
  header.writeUInt32LE(members.length);
  for (const [index, member] of members.entries()) header.writeUInt32LE(member.length, 4 * (index + 1));
  return Buffer.concat([header, ...members]);
}

test('partition gzip members decode in record order even when jobs finish in another order', async () => {
  const first = Buffer.from('level and wall');
  const second = Buffer.from('partition geometry');
  const input = packet(gzipSync(first), gzipSync(second));
  const { jobs, outputLength } = planPartitionInflation(input);
  const shared = new Uint8Array(new SharedArrayBuffer(input.length));
  shared.set(input);
  const output = new Uint8Array(new SharedArrayBuffer(outputLength));

  await inflatePartitionMember(shared, jobs[1], output);
  await inflatePartitionMember(shared, jobs[0], output);

  assert.deepEqual(Buffer.from(output), Buffer.concat([first, second]));
});

test('partition gzip rejects corrupt members and output larger than the batch budget', async () => {
  const member = gzipSync(Buffer.from('stored record'));
  const corrupt = Buffer.from(member);
  corrupt[corrupt.length - 8] ^= 1;
  const input = packet(member, corrupt);
  const { jobs, outputLength } = planPartitionInflation(input);
  const output = new Uint8Array(outputLength);
  await assert.rejects(inflatePartitionMember(input, jobs[1], output));

  const tooLarge = Buffer.from(member);
  tooLarge.writeUInt32LE(32 * 1024 * 1024 + 1, tooLarge.length - 4);
  assert.throws(() => planPartitionInflation(packet(member, tooLarge)), /batch budget/);
});

test('the partition worker waits for a message before confirming readiness', async t => {
  const previous = globalThis.self;
  const messages = [];
  globalThis.self = { postMessage: message => messages.push(message) };
  t.after(() => {
    if (previous === undefined) delete globalThis.self;
    else globalThis.self = previous;
  });

  await import('./parallel/partition-inflate-worker.js');
  assert.deepEqual(messages, []);
  await self.onmessage({ data: 'ready-check' });
  assert.deepEqual(messages, [{ ready: typeof DecompressionStream === 'function' }]);
});
