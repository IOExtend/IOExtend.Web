// After this many frames without a read the rest cannot be loaded: a page failed or the memory of the viewer is used up.
const idleFrames = 30;

// Waits until the viewer has drawn everything in view in its final detail. The coarse stand-ins it draws until then look
// like a broken model.
export async function completeView(stats, nextFrame) {
  for (let idle = 0; ;) {
    const { triangles, pending, fallback } = stats();
    idle = triangles > 0 && !pending ? idle + 1 : 0;
    if (idle && (!fallback || idle > idleFrames)) return;
    await nextFrame();
  }
}
