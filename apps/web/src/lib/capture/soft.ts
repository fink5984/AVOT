/**
 * Soft (out of focus) photos, told from the sharpness number the server measures for every photo (variance of the
 * Laplacian of the picture, derivatives.ts). The fixed "blurSuspect" limit of 12 is far too low for books: in the shots of
 * a healthy day the typical photo measures 300-500 and the tenth lowest about 100, while a whole session shot with the lens
 * out of focus measured 30-100. So the limit here is 120, and a warning needs more than one soft photo in a row (a dark,
 * plain cover or an edge-on shot is soft by nature) - or one that is very soft.
 */
export const SOFT_SHARPNESS = 120;
export const VERY_SOFT_SHARPNESS = 60;

type WithQuality = { quality?: { blurSuspect?: boolean; metrics?: { sharpness?: number } } | null; processed?: { warnings?: string[] } | null };

/**
 * The number is the sharpness of the WHOLE frame: a small object (a bookmark, a booklet) on a large green frame leaves
 * most of the frame flat, so the number comes out low even when the object is sharp. For a photo of a small object
 * (the detection says "too small": under 8% of the frame) the number says nothing, and it is treated as not measured.
 */
const diluted = (a: WithQuality) => !!a.processed?.warnings?.includes("TOO_SMALL");

/** null = not measured yet, or not meaningful for this photo */
export function sharpnessOf(a: WithQuality): number | null {
  if (diluted(a)) return null;
  const v = a.quality?.metrics?.sharpness;
  return typeof v === "number" ? v : null;
}

export function isSoftPhoto(a: WithQuality): boolean {
  if (diluted(a)) return false;
  const v = sharpnessOf(a);
  return v !== null ? v < SOFT_SHARPNESS : !!a.quality?.blurSuspect;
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
