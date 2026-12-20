import assert from 'node:assert/strict';
import test from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createPartitionInflater, inflatePartitionMember, planPartitionInflation } from './parallel/partition-inflate.js';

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

function memory(bytes) {
  return { length: bytes.length, copyTo(target) { target.set(bytes); } };
}

async function pool(t, handle) {
  const previous = globalThis.Worker;
  const stopped = new Set();
  globalThis.Worker = class {
    postMessage(data) {
      if (data === 'ready-check') this.onmessage({ data: { ready: true } });
      else handle(data);
    }
    terminate() { stopped.add(this); }
  };
  t.after(() => {
    if (previous === undefined) delete globalThis.Worker;
    else globalThis.Worker = previous;
  });
  const inflater = createPartitionInflater(2);
  t.after(() => inflater.close());
  assert.ok(await inflater.ready);
  return { inflater, stopped };
}

function complete({ source, jobs, output, state }) {
  try {
    for (let index = Atomics.add(state, 0, 1); index < jobs.length; index = Atomics.add(state, 0, 1)) {
      const job = jobs[index];
      const bytes = gunzipSync(source.subarray(job.start, job.end));
      assert.equal(bytes.length, job.outputEnd - job.outputStart);
      output.set(bytes, job.outputStart);
    }
  } catch {
    Atomics.store(state, 2, 1);
  } finally {
    Atomics.sub(state, 1, 1);
  }
}

test('smaller batches reuse storage with exact lengths and a single reply per packet', async t => {
  const slots = [];
  const { inflater, stopped } = await pool(t, data => {
    if (Atomics.load(data.state, 1) === 2) slots.push(data);
    complete(data);
  });
  for (const value of [Buffer.from('a long string of distinct words and letters'), Buffer.from('A')]) {
    const encoded = packet(gzipSync(Buffer.alloc(0)), gzipSync(value));
    assert.equal(inflater.inflate(memory(encoded)), value.length);
    assert.equal(slots.at(-1).source.length, encoded.length);
    assert.equal(slots.at(-1).output.length, value.length);
    const out = Buffer.alloc(value.length);
    assert.equal(inflater.copyReply(out), true);
    assert.deepEqual(out, value);
  }
  assert.equal(slots[0].source.buffer, slots[1].source.buffer);
  assert.equal(slots[0].output.buffer, slots[1].output.buffer);
  assert.notEqual(slots[0].state.buffer, slots[1].state.buffer);
  assert.equal(stopped.size, 0);
  assert.equal(inflater.copyReply(Buffer.alloc(1)), false);
  assert.equal(stopped.size, 2);
});

for (const failure of ['size', 'checksum', 'timeout', 'dispatch', 'copy', 'unread']) {
  test('failed partition batch retires shared storage on ' + failure, async t => {
    let sent = 0;
    const { inflater, stopped } = await pool(t, data => {
      sent++;
      if (failure === 'dispatch' && sent === 2) throw new Error('Dispatch failed.');
      if (failure !== 'timeout') complete(data);
    });
    if (failure === 'timeout') t.mock.method(Atomics, 'wait', () => 'timed-out');
    const value = gzipSync(Buffer.from('a'));
    const corrupt = Buffer.from(value);
    if (failure === 'checksum') corrupt[corrupt.length - 8] ^= 1;
    const input = memory(packet(value, corrupt));
    const length = inflater.inflate(input);
    if (failure === 'size' || failure === 'copy' || failure === 'unread') {
      assert.equal(length, 2);
      if (failure === 'size') assert.equal(inflater.copyReply(Buffer.alloc(1)), false);
      if (failure === 'copy') assert.equal(inflater.copyReply({ length, set() { throw new Error('Copy failed.'); } }), false);
      if (failure === 'unread') assert.equal(inflater.inflate(input), 0);
    } else assert.equal(length, 0);
    assert.equal(stopped.size, 2);
    assert.equal(inflater.inflate(input), 0);
    assert.equal(inflater.copyReply(Buffer.alloc(2)), false);
    assert.equal(sent, 2);
  });
}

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
