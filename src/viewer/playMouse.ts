import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/** For the frame stats: the mouse motion's answers since last read (how long each took to come back, and how many had nothing in them). */
export const playMouseStats = { answers: 0, empty: 0, rttSum: 0, rttMax: 0, frames: 0, still: 0, delay: 0, backSum: 0 };
export function playMouseStatsLine(): string {
  const s = playMouseStats;
  if (!s.frames) return "";
  const out = `mouse: ${s.answers} answers / ${s.frames} frames, round trip ${s.answers ? (s.rttSum / s.answers).toFixed(1) : "-"} ms (longest ${s.rttMax.toFixed(1)}), (of it, coming back past the quickest ${s.answers ? (s.backSum / s.answers).toFixed(1) : "-"}), empty ${s.answers ? Math.round((s.empty / s.answers) * 100) : 0}%, frames not turned ${Math.round((s.still / s.frames) * 100)}%, held back ${s.delay.toFixed(0)} ms`;
  s.answers = s.empty = s.rttSum = s.rttMax = s.frames = s.still = s.backSum = 0;
  return out;
}

export type CaptureMouse = (surface: HTMLElement, motion: (x: number, y: number) => void, released: () => void, wheel: (delta: number) => void, buttons: (flags: number) => void) => Promise<() => void>;

/** Use native raw motion: WebView2 pointer lock always displays its own localhost banner. */
export const capturePlayMouse: CaptureMouse = async (surface, motion, released, wheel, buttons) => {
  const id = crypto.randomUUID();
  // All the motion so far comes back with when the app read it, once a frame, a moment later. How late varies: a frame, sometimes three
  // (the page's messages are answered between its frames, behind everything else sent), and turning by each answer as it came made the
  // view turn in lumps (turned twice in one frame, not at all in the next). So the reads are kept, timed by the app's clock, and each
  // frame turns the view to where the mouse was a moment ago (the reads on either side of it, mixed): in step with the frames, late by
  // about as long as a read takes to come and the next to follow.
  type Read = { t: number; x: number; y: number };
  let reads: Read[] = [], frame = 0, live = true, inFlight = 0;
  let offset = Infinity; // the page's clock less the app's, at the quickest answer
  const ages: number[] = []; // how old the newest read was, each recent frame (past the quickest answer)
  let shownX = 0, shownY = 0, started = false;
  const at = (t: number): [number, number] => {
    if (t <= reads[0].t) return [reads[0].x, reads[0].y];
    for (let i = 1; i < reads.length; i++) {
      const b = reads[i];
      if (t <= b.t) {
        const a = reads[i - 1], k = (t - a.t) / Math.max(1e-6, b.t - a.t);
        return [a.x + (b.x - a.x) * k, a.y + (b.y - a.y) * k];
      }
    }
    const last = reads[reads.length - 1];
    return [last.x, last.y];
  };
  const take = () => {
    if (!live) return;
    frame = requestAnimationFrame(take);
    const now = performance.now();
    if (reads.length && Number.isFinite(offset)) {
      // (late by as old as the newest read gets, nearly always: the wait for an answer and the time between them)
      ages.push(now - offset - reads[reads.length - 1].t);
      if (ages.length > 60) ages.shift();
      const sorted = [...ages].sort((a, b) => a - b);
      const delay = Math.min(150, Math.max(4, sorted[Math.floor(sorted.length * 0.95)]));
      playMouseStats.delay = delay;
      const [x, y] = at(now - offset - delay);
      if (!started) { shownX = x; shownY = y; started = true; }
      const dx = x - shownX, dy = y - shownY;
      shownX = x; shownY = y;
      if (dx || dy) motion(dx, dy);
      playMouseStats.frames++;
      if (!dx && !dy) playMouseStats.still++;
    }
    // (one at a time: more in flight only queued up behind each other and the poses, and came back far later)
    if (inFlight >= 1) return;
    inFlight++;
    const sent = performance.now();
    invoke<[number, number, number]>("play_mouse_take", { id }).then(([t, x, y]) => {
      const got = performance.now();
      if (!live || t < 0) return;
      playMouseStats.answers++;
      playMouseStats.rttSum += got - sent;
      playMouseStats.rttMax = Math.max(playMouseStats.rttMax, got - sent);
      const last = reads[reads.length - 1];
      if (last && x === last.x && y === last.y) playMouseStats.empty++;
      offset = Math.min(offset, got - t);
      // (how much of the wait is on the way back, from when the app read it: past the quickest there has been, so the rest was on the way there)
      playMouseStats.backSum += got - t - offset;
      // (kept in the app's order: an answer can come back after a later one)
      let i = reads.length;
      while (i > 0 && reads[i - 1].t > t) i--;
      reads.splice(i, 0, { t, x, y });
      // (only the last second is needed)
      while (reads.length > 2 && reads[1].t < t - 1000) reads.shift();
    }, () => undefined).finally(() => { inFlight--; });
  };
  const offMotion = () => { live = false; cancelAnimationFrame(frame); };
  let offRelease: (() => void) | undefined;
  let offWheel: (() => void) | undefined;
  let offButtons: (() => void) | undefined;
  try {
    offRelease = await listen<string>("play-mouse-released", ({ payload }) => { if (payload === id) released(); });
    offWheel = await listen<[string, number]>("play-mouse-wheel", ({ payload }) => { if (payload[0] === id) wheel(payload[1]); });
    offButtons = await listen<[string, number]>("play-mouse-buttons", ({ payload }) => { if (payload[0] === id) buttons(payload[1]); });
    const rect = surface.getBoundingClientRect();
    await invoke("play_mouse_start", { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, id });
    frame = requestAnimationFrame(take);
  } catch (error) {
    offMotion(); offRelease?.(); offWheel?.(); offButtons?.();
    throw error;
  }
  return () => {
    offMotion(); offRelease?.(); offWheel?.(); offButtons?.();
    void invoke("play_mouse_stop", { id }).catch(console.error);
  };
};
