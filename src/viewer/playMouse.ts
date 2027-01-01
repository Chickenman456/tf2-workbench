import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/** For the frame stats: the mouse motion's answers since last read (how long each took to come back, and how many had nothing in them). */
export const playMouseStats = { answers: 0, empty: 0, rttSum: 0, rttMax: 0, frames: 0, still: 0 };
export function playMouseStatsLine(): string {
  const s = playMouseStats;
  if (!s.frames) return "";
  const out = `mouse: ${s.answers} answers / ${s.frames} frames, round trip ${s.answers ? (s.rttSum / s.answers).toFixed(1) : "-"} ms (longest ${s.rttMax.toFixed(1)}), empty ${s.answers ? Math.round((s.empty / s.answers) * 100) : 0}%, frames not turned ${Math.round((s.still / s.frames) * 100)}%`;
  s.answers = s.empty = s.rttSum = s.rttMax = s.frames = s.still = 0;
  return out;
}

export type CaptureMouse = (surface: HTMLElement, motion: (x: number, y: number) => void, released: () => void, wheel: (delta: number) => void, buttons: (flags: number) => void) => Promise<() => void>;

/** Use native raw motion: WebView2 pointer lock always displays its own localhost banner. */
export const capturePlayMouse: CaptureMouse = async (surface, motion, released, wheel, buttons) => {
  const id = crypto.randomUUID();
  // the motion since the last frame, asked for once a frame. The answer comes back a moment later, sometimes after the next frame (and
  // then with two frames' motion at once): turning by each answer as it comes made the view stutter. What comes back is queued and the
  // view turns each frame by what the mouse did over the last answer's span, so a frame without an answer still turns as far.
  let taking = false, frame = 0, live = true;
  let pendingX = 0, pendingY = 0, rateX = 0, rateY = 0, lastAnswer = performance.now(), lastFrame = performance.now();
  const take = () => {
    if (!live) return;
    frame = requestAnimationFrame(take);
    const now = performance.now(), dt = Math.min(0.1, (now - lastFrame) / 1000);
    lastFrame = now;
    // this frame's share of what is queued (all of it once it is little, or when the mouse has stopped)
    let x = Math.abs(pendingX) < 1 ? pendingX : Math.sign(pendingX) * Math.min(Math.abs(pendingX), Math.max(Math.abs(rateX) * dt, Math.abs(pendingX) * 0.5));
    let y = Math.abs(pendingY) < 1 ? pendingY : Math.sign(pendingY) * Math.min(Math.abs(pendingY), Math.max(Math.abs(rateY) * dt, Math.abs(pendingY) * 0.5));
    if (!Number.isFinite(x)) x = pendingX;
    if (!Number.isFinite(y)) y = pendingY;
    pendingX -= x; pendingY -= y;
    if (x || y) motion(x, y);
    playMouseStats.frames++;
    if (!x && !y) playMouseStats.still++;
    if (taking) return;
    taking = true;
    const sent = performance.now();
    invoke<[number, number]>("play_mouse_take", { id }).then(([ax, ay]) => {
      const t = performance.now(), span = Math.max(1 / 240, (t - lastAnswer) / 1000);
      playMouseStats.answers++;
      if (!ax && !ay) playMouseStats.empty++;
      playMouseStats.rttSum += t - sent;
      playMouseStats.rttMax = Math.max(playMouseStats.rttMax, t - sent);
      lastAnswer = t;
      if (!live) return;
      pendingX += ax; pendingY += ay;
      rateX = ax / span; rateY = ay / span;
    }, () => undefined).finally(() => { taking = false; });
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
