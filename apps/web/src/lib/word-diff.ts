/** A word-level comparison of two texts, for showing what a draft adds and removes. */
export type DiffPart = { kind: "same" | "added" | "removed"; text: string };

/** words, spaces and punctuation as separate tokens, so a changed comma does not mark the word before it */
const TOKEN = /\s+|[^\s.,;:!?()"']+|[.,;:!?()"']/g;
/** above this the table would be too large: the texts are shown as replaced whole */
const MAX_CELLS = 4_000_000;

export function wordDiff(before: string, after: string): DiffPart[] {
  const a = before.match(TOKEN) ?? [];
  const b = after.match(TOKEN) ?? [];
  const out: DiffPart[] = [];
  const push = (kind: DiffPart["kind"], text: string) => {
    const last = out[out.length - 1];
    if (last?.kind === kind) last.text += text;
    else out.push({ kind, text });
  };
  if (a.length * b.length > MAX_CELLS) {
    if (before) push("removed", before);
    if (after) push("added", after);
    return out;
  }
  const w = b.length + 1;
  const len = new Int32Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) len[i * w + j] = a[i] === b[j] ? len[(i + 1) * w + j + 1]! + 1 : Math.max(len[(i + 1) * w + j]!, len[i * w + j + 1]!);
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      push("same", a[i]!);
      i++;
      j++;
    } else if (i < a.length && (j >= b.length || len[(i + 1) * w + j]! >= len[i * w + j + 1]!)) push("removed", a[i++]!);
    else push("added", b[j++]!);
  }
  return out;
}
