"use client";

/*
 * Looking at the server again and again costs the database every time (a page that is left open all day asks thousands of
 * times). A status is asked for only while the person is really there: the tab is shown and something was touched in the
 * last few minutes. When the person comes back, the status is read at once, so nothing is ever shown old for long.
 */

const IDLE_AFTER_MS = 3 * 60_000;
let lastTouch = Date.now();
let listening = false;
const waiting = new Set<() => void>();

function touch() {
  const wasIdle = Date.now() - lastTouch > IDLE_AFTER_MS;
  lastTouch = Date.now();
  if (wasIdle) for (const fn of [...waiting]) fn();
}

function listen() {
  if (listening || typeof window === "undefined") return;
  listening = true;
  for (const ev of ["pointerdown", "keydown", "scroll", "touchstart"]) window.addEventListener(ev, touch, { passive: true, capture: true });
  // moving the mouse counts too, but is checked at most once a second
  let last = 0;
  window.addEventListener("pointermove", () => {
    const now = Date.now();
    if (now - last > 1000) {
      last = now;
      touch();
    }
  }, { passive: true, capture: true });
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && touch());
}

/** is the person here: the tab is shown and something was touched in the last minutes */
export function personIsHere(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "visible" && Date.now() - lastTouch <= IDLE_AFTER_MS;
}

/** calls `fn` when the person comes back after a stretch of nobody being here; returns the function that stops it */
export function onPersonBack(fn: () => void): () => void {
  listen();
  waiting.add(fn);
  return () => void waiting.delete(fn);
}

/**
 * Calls `fn` every `everyMs` while the person is here. After a stretch of nobody being here, the first touch calls it at
 * once. Returns the function that stops it.
 */
export function pollWhileHere(fn: () => void, everyMs: number): () => void {
  listen();
  const timer = setInterval(() => personIsHere() && fn(), everyMs);
  const back = () => document.visibilityState === "visible" && fn();
  waiting.add(back);
  return () => {
    clearInterval(timer);
    waiting.delete(back);
  };
}
