import assert from 'node:assert/strict';
import test from 'node:test';
import { completeView } from './complete-view.js';

// Each step is what the viewer reports after one more frame; the last one stays.
async function framesUntilShown(steps) {
  let frame = 0;
  await completeView(() => steps[Math.min(frame, steps.length - 1)], async () => {
    if (++frame > 100) throw new Error('never shown');
  });
  return frame;
}
const stats = (triangles, pending, fallback) => ({ triangles, pending, fallback });

test('the model is shown when everything in view is drawn in its final detail', async () => {
  assert.equal(await framesUntilShown([stats(0, 0, 0), stats(50, 6, 3), stats(80, 0, 3), stats(300, 6, 1), stats(900, 0, 0)]), 4);
  assert.equal(await framesUntilShown([stats(50, 0, 0)]), 0);
});

test('a frame without reads between two batches does not count as the end', async () => {
  const batches = Array.from({ length: 20 }, (_, index) => stats(50 + index, index % 2 ? 0 : 6, 2));
  assert.equal(await framesUntilShown([...batches, stats(900, 0, 0)]), 20);
});

test('a page that cannot be loaded does not keep the model hidden', async () => {
  const shown = await framesUntilShown([stats(50, 6, 2), stats(700, 0, 1)]);
  assert(shown > 5 && shown < 60, String(shown));
});

test('nothing is shown before the first triangles, and an error of the viewer ends the wait', async () => {
  await assert.rejects(framesUntilShown([stats(0, 0, 0)]), /never shown/);
  await assert.rejects(completeView(() => { throw new Error('broken page'); }, async () => {}), /broken page/);
});
