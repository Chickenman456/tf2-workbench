/**
 * What the frame stats measure of where the time goes: each IPC command's calls (how many, how long from call to answer, how much came
 * back), the main thread's long tasks (50 ms or more, as the browser reports them) and named spans of the frame (the view's frame, Play's).
 * Cleared each time they are read.
 */
const ipc = new Map<string, { n: number; total: number; max: number; bytes: number }>();
const spans = new Map<string, { n: number; total: number; max: number }>();
let longTasks = { n: 0, total: 0, max: 0 };
let watching = false;
/** How long a message posted to the page waits before it runs (the page's task queue), sampled once a frame. */
let queue = { n: 0, total: 0, max: 0 };
let probing = false;
function probeQueue() {
  if (probing) return;
  probing = true;
  const channel = new MessageChannel();
  let sent = 0;
  channel.port1.onmessage = () => { const w = performance.now() - sent; queue.n++; queue.total += w; queue.max = Math.max(queue.max, w); };
  const frame = () => { sent = performance.now(); channel.port2.postMessage(0); requestAnimationFrame(frame); };
  requestAnimationFrame(frame);
}

export function recordIpc(cmd: string, ms: number, result: unknown) {
  const s = ipc.get(cmd) ?? { n: 0, total: 0, max: 0, bytes: 0 };
  s.n++; s.total += ms; s.max = Math.max(s.max, ms);
  if (result instanceof ArrayBuffer) s.bytes += result.byteLength;
  ipc.set(cmd, s);
}

export function recordSpan(name: string, ms: number) {
  const s = spans.get(name) ?? { n: 0, total: 0, max: 0 };
  s.n++; s.total += ms; s.max = Math.max(s.max, ms);
  spans.set(name, s);
}

function watchLongTasks() {
  if (watching) return;
  watching = true;
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) { longTasks.n++; longTasks.total += e.duration; longTasks.max = Math.max(longTasks.max, e.duration); }
    }).observe({ type: "longtask", buffered: false });
  } catch { /* not in this browser */ }
}

/** The lines for the frame stats, and everything measured since the last call forgotten. */
export function perfStatsLines(): string[] {
  watchLongTasks();
  probeQueue();
  const out: string[] = [];
  const sp = [...spans].map(([k, s]) => `${k} ${(s.total / s.n).toFixed(1)}/${s.max.toFixed(1)} ms`);
  out.push(`main thread: ${sp.join(", ")}; long tasks ${longTasks.n} (longest ${longTasks.max.toFixed(0)} ms, total ${longTasks.total.toFixed(0)} ms); a posted task waits ${queue.n ? (queue.total / queue.n).toFixed(1) : "-"}/${queue.max.toFixed(1)} ms`);
  const top = [...ipc].sort((a, b) => b[1].total - a[1].total).slice(0, 6);
  if (top.length) out.push("ipc: " + top.map(([k, s]) => `${k} ${s.n}x ${(s.total / s.n).toFixed(0)}/${s.max.toFixed(0)} ms${s.bytes ? ` ${(s.bytes / 1024).toFixed(0)} KB` : ""}`).join(", "));
  ipc.clear(); spans.clear(); longTasks = { n: 0, total: 0, max: 0 }; queue = { n: 0, total: 0, max: 0 };
  return out;
}
