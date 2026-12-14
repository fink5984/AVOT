/*
 * A green screen that does not reach the edge of the frame leaves a narrow strip of wall (or of the screen's own frame)
 * along one side. The segmentation then sees something touching the frame, is not sure of anything and cuts nothing. The
 * strip is painted with the backdrop beside it - only in the copy the segmentation looks at - before it looks.
 *
 * Careful by design: a strip is something that starts AT the edge, ends within a few percent of it, is followed by
 * backdrop, and runs along most of that side. A book that reaches the edge is none of these, and is left as it is.
 */

/** how deep from the edge a strip may reach (part of that dimension) */
const DEPTH = 0.07;
/** backdrop that must follow the strip */
const AFTER = 0.02;
/** part of the side the strip must run along */
const ALONG = 0.6;

const green = (d: Uint8Array | Uint8ClampedArray, o: number) => d[o + 1]! > 60 && d[o + 1]! - Math.max(d[o]!, d[o + 2]!) > 30;

/** Paints strips along the edges of an RGB picture (in place). Returns how many sides had one. */
export function clearEdgeStrips(data: Uint8Array | Uint8ClampedArray, width: number, height: number): number {
  let sides = 0;
  for (const side of ["left", "right", "top", "bottom"] as const) {
    const horizontal = side === "left" || side === "right";
    const lines = horizontal ? height : width; // rows for a side strip, columns for a top or bottom one
    const length = horizontal ? width : height;
    const depth = Math.max(2, Math.round(length * DEPTH));
    const after = Math.max(2, Math.round(length * AFTER));
    const offset = (line: number, i: number) => {
      const at = side === "left" || side === "top" ? i : length - 1 - i;
      return (horizontal ? line * width + at : at * width + line) * 3;
    };
    /** how many pixels of this line, counted from the edge, belong to the strip (0 = none) */
    const reach = (line: number): number => {
      // it starts at the very edge
      if (green(data, offset(line, 0)) && green(data, offset(line, 1))) return 0;
      let last = -1;
      for (let i = 0; i < depth + after && i < length; i++) if (!green(data, offset(line, i))) last = i;
      // and ends within the allowed depth, with backdrop after it
      return last >= 0 && last < depth ? last + 2 : 0;
    };
    const reaches = new Int32Array(lines);
    let found = 0;
    for (let line = 0; line < lines; line++) if ((reaches[line] = reach(line)) > 0) found++;
    if (found < lines * ALONG) continue;
    sides++;
    for (let line = 0; line < lines; line++) {
      const n = reaches[line]!;
      if (!n || n >= length) continue;
      const from = offset(line, Math.min(length - 1, n + 1));
      for (let i = 0; i < n; i++) {
        const o = offset(line, i);
        data[o] = data[from]!;
        data[o + 1] = data[from + 1]!;
        data[o + 2] = data[from + 2]!;
      }
    }
  }
  return sides;
}
