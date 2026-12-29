/**
 * Soft (out of focus) photos, told from the sharpness number the server measures for every photo (variance of the
 * Laplacian of the whole frame, derivatives.ts). The fixed "blurSuspect" limit of 12 is far too low for books.
 *
 * The number is measured on the WHOLE frame, so it falls when the object fills only a small part of it: the green
 * around it is flat. A book that fills 18% of the frame reads about a third of what the same sharp book reads when it
 * fills the frame, and a bookmark that fills 2.6% reads 1/13th. So the number is brought back to "the object fills
 * a third of the frame" before it is judged: divided by (the share of the frame the object fills / 0.35), for objects
 * smaller than that. On the live data (16,000 photos with a detected object) this brings a healthy photo under the limit
 * 5% of the time instead of 12%, while 88% of the photos of a whole session shot out of focus are still caught.
 * A warning needs more than one soft photo in a row (a dark plain cover is soft by nature) - or one that is very soft.
 */
export const SOFT_SHARPNESS = 150;
export const VERY_SOFT_SHARPNESS = 60;
/** an object that fills this share of the frame (or more) is judged by the raw number */
const FULL_SHARE = 0.35;
/** below this share the position of the object is a guess: the number says nothing */
const MIN_SHARE = 0.005;

type WithQuality = {
  quality?: { blurSuspect?: boolean; metrics?: { sharpness?: number } } | null;
  processed?: { warnings?: string[]; bounds?: { w: number; h: number } | null } | null;
};

/** the share of the frame the detected object fills; null = not known */
function shareOf(a: WithQuality): number | null {
  const b = a.processed?.bounds;
  return b && b.w > 0 && b.h > 0 ? Math.min(1, b.w * b.h) : null;
}

/** null = not measured yet, or not meaningful for this photo */
export function sharpnessOf(a: WithQuality): number | null {
  const raw = a.quality?.metrics?.sharpness;
  if (typeof raw !== "number") return null;
  const share = shareOf(a);
  if (share === null) {
    // the object was not located (no processing): a photo the detection called "too small" cannot be judged, any other is taken as it is
    return a.processed?.warnings?.includes("TOO_SMALL") ? null : raw;
  }
  if (share < MIN_SHARE) return null;
  return share >= FULL_SHARE ? raw : raw / (share / FULL_SHARE);
}

export function isSoftPhoto(a: WithQuality): boolean {
  const v = sharpnessOf(a);
  if (v !== null) return v < SOFT_SHARPNESS;
  // never measured (an older photo): the server's own flag; a measured-but-meaningless one is not soft
  return typeof a.quality?.metrics?.sharpness === "number" ? false : !!a.quality?.blurSuspect;
}

/**
 * The newest photos of the book being shot (newest first): is the camera out of focus?
 * `waiting` = some of the newest photos are not measured yet (the server measures a few seconds after the upload).
 */
export function softWarning(newestFirst: WithQuality[], window = 3): { warn: boolean; soft: number; measured: number; waiting: boolean } {
  const last = newestFirst.slice(0, window);
  const measured = last.filter((a) => sharpnessOf(a) !== null);
  const soft = measured.filter((a) => sharpnessOf(a)! < SOFT_SHARPNESS).length;
  const veryLast = measured[0] ? sharpnessOf(measured[0])! : null;
  const warn = soft >= 2 || (veryLast !== null && veryLast < VERY_SOFT_SHARPNESS);
  return { warn, soft, measured: measured.length, waiting: measured.length < last.length };
}
