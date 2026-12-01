import { segmentsFor, type Segment } from "./rich-text";

/*
 * Word-level comparison of two versions of a catalog text, for the "שינויי המפקיד" view.
 *
 *  - The texts are compared as WORDS (letters + Hebrew points + digits, keeping abbreviations such as תשע״ה, ז"ל, ר׳ as
 *    one word), whitespace runs and single punctuation marks, never as characters or whole paragraphs: adding one short
 *    sentence inside a long paragraph marks only that sentence.
 *  - Unchanged head and tail are cut first; a large middle is first aligned line by line, so a small change in a long
 *    text never turns into hundreds of deleted and re-added words, and the work stays bounded.
 *  - Readability: a lone unchanged word (or only spaces / punctuation) squeezed between two changes is folded into the
 *    change, and inside each changed place the removed text comes before the added text ("דפוס ישן" → "מהדורה ראשונה,
 *    דפוס לבוב"), the way an editor reads a correction.
 *  - Formatting is compared separately on the words both versions share: a word that was only made bold (or lost its
 *    bold / underline / color) is a FORMAT change, never "deleted and written again".
 *
 * The result always spells both texts exactly: "eq" + "fmt" + "del" pieces in order = the old text, "eq" + "fmt" + "ins"
 * pieces in order = the new text (the unit tests check it).
 */

export type DiffKind = "eq" | "del" | "ins" | "fmt";

export interface DiffPiece {
  kind: DiffKind;
  /** the text with its formatting: old formatting for "del", new formatting for "eq" / "ins" / "fmt" */
  segs: Segment[];
  /** "fmt" only: what changed, in Hebrew ("נוספה הדגשה") */
  note?: string;
  /** index of the change place this piece belongs to (navigation "השינוי הבא"); undefined for "eq" */
  change?: number;
}

export interface TextDiff {
  pieces: DiffPiece[];
  changed: boolean;
  /** number of change places (a deletion followed by its replacement is one place) */
  changeCount: number;
  wordsAdded: number;
  wordsRemoved: number;
  formatChanges: number;
}

type Style = Omit<Segment, "t">;
interface Tok {
  t: string;
  at: number;
}
type Op = { kind: "eq"; a: number; b: number; len: number } | { kind: "del"; a: number; len: number } | { kind: "ins"; b: number; len: number };

/** a word may contain an inner gershayim / geresh / apostrophe / quote / hyphen / maqaf followed by more letters */
const TOKEN = /\s+|[\p{L}\p{M}\p{N}]+(?:[״׳'"\-־][\p{L}\p{M}\p{N}]+)*|[^\s\p{L}\p{M}\p{N}]/gu;
const IS_WORD = /[\p{L}\p{N}]/u;
/** above this many token pairs, the middle is aligned line by line first */
const MAX_CELLS = 2_500_000;

function tokenize(text: string): Tok[] {
  const out: Tok[] = [];
  for (const m of text.matchAll(TOKEN)) out.push({ t: m[0], at: m.index! });
  return out;
}

/** Longest common subsequence of two token lists, as ops (indices are relative to the given lists). */
function lcsOps(A: string[], B: string[]): Op[] {
  const n = A.length;
  const m = B.length;
  const w = m + 1;
  const L = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i * w + j] = A[i] === B[j] ? L[(i + 1) * w + j + 1]! + 1 : Math.max(L[(i + 1) * w + j]!, L[i * w + j + 1]!);
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) {
      ops.push({ kind: "eq", a: i, b: j, len: 1 });
      i++;
      j++;
    } else if (L[(i + 1) * w + j]! >= L[i * w + j + 1]!) ops.push({ kind: "del", a: i++, len: 1 });
    else ops.push({ kind: "ins", b: j++, len: 1 });
  }
  while (i < n) ops.push({ kind: "del", a: i++, len: 1 });
  while (j < m) ops.push({ kind: "ins", b: j++, len: 1 });
  return ops;
}

/** Token ops for A[a0..a1) vs B[b0..b1): head / tail first, then an exact LCS, or a line alignment for a big middle. */
function diffRange(A: string[], B: string[], a0: number, a1: number, b0: number, b1: number, depth = 0): Op[] {
  const ops: Op[] = [];
  while (a0 < a1 && b0 < b1 && A[a0] === B[b0]) ops.push({ kind: "eq", a: a0++, b: b0++, len: 1 });
  const tail: Op[] = [];
  while (a1 > a0 && b1 > b0 && A[a1 - 1] === B[b1 - 1]) tail.unshift({ kind: "eq", a: --a1, b: --b1, len: 1 });
  const n = a1 - a0;
  const m = b1 - b0;
  if (n === 0) for (let j = b0; j < b1; j++) ops.push({ kind: "ins", b: j, len: 1 });
  else if (m === 0) for (let i = a0; i < a1; i++) ops.push({ kind: "del", a: i, len: 1 });
  else if (n * m <= MAX_CELLS) {
    for (const o of lcsOps(A.slice(a0, a1), B.slice(b0, b1))) ops.push(o.kind === "eq" ? { ...o, a: o.a + a0, b: o.b + b0 } : o.kind === "del" ? { ...o, a: o.a + a0 } : { ...o, b: o.b + b0 });
  } else if (depth < 2) {
    ops.push(...alignByLines(A, B, a0, a1, b0, b1, depth));
  } else {
    // pathological (one enormous changed line): shown as replaced, never computed character by character
    for (let i = a0; i < a1; i++) ops.push({ kind: "del", a: i, len: 1 });
    for (let j = b0; j < b1; j++) ops.push({ kind: "ins", b: j, len: 1 });
  }
  return [...ops, ...tail];
}

/** Splits a token range into lines (a token holding "\n" ends a line) and aligns equal lines first. */
function alignByLines(A: string[], B: string[], a0: number, a1: number, b0: number, b1: number, depth: number): Op[] {
  const lines = (T: string[], s: number, e: number) => {
    const out: { s: number; e: number; key: string }[] = [];
    let start = s;
    for (let i = s; i < e; i++) {
      if (T[i]!.includes("\n") || i === e - 1) {
        out.push({ s: start, e: i + 1, key: T.slice(start, i + 1).join("") });
        start = i + 1;
      }
    }
    return out;
  };
  const la = lines(A, a0, a1);
  const lb = lines(B, b0, b1);
  const lineOps = la.length * lb.length <= MAX_CELLS ? lcsOps(la.map((l) => l.key), lb.map((l) => l.key)) : null;
  if (!lineOps) return diffRange(A, B, a0, a1, b0, b1, 99);
  const ops: Op[] = [];
  let pa = a0;
  let pb = b0;
  for (const o of lineOps) {
    if (o.kind !== "eq") continue;
    const x = la[o.a]!;
    const y = lb[o.b]!;
    // the unmatched lines before this anchor, compared word by word
    ops.push(...diffRange(A, B, pa, x.s, pb, y.s, depth + 1));
    for (let k = 0; k < x.e - x.s; k++) ops.push({ kind: "eq", a: x.s + k, b: y.s + k, len: 1 });
    pa = x.e;
    pb = y.e;
  }
  ops.push(...diffRange(A, B, pa, a1, pb, b1, depth + 1));
  return ops;
}

interface Region {
  kind: "eq" | "chg";
  /** eq: token indices in A and B; chg: deleted A tokens, inserted B tokens (in order) */
  a: number[];
  b: number[];
}

/** Groups ops into equal runs and change places; folds a lone short equality between two changes into the change. */
function regions(ops: Op[], A: string[], B: string[]): Region[] {
  const raw: Region[] = [];
  for (const o of ops) {
    const kind = o.kind === "eq" ? "eq" : "chg";
    let last = raw[raw.length - 1];
    if (!last || last.kind !== kind) raw.push((last = { kind, a: [], b: [] }));
    if (o.kind === "eq") {
      last.a.push(o.a);
      last.b.push(o.b);
    } else if (o.kind === "del") last.a.push(o.a);
    else last.b.push(o.b);
  }
  // fold: [chg][eq: at most one word + spaces/punctuation][chg] → one change (repeat until stable)
  let changed = true;
  let list = raw;
  while (changed) {
    changed = false;
    const out: Region[] = [];
    for (let i = 0; i < list.length; i++) {
      const r = list[i]!;
      const prev = out[out.length - 1];
      const next = list[i + 1];
      if (r.kind === "eq" && prev?.kind === "chg" && next?.kind === "chg" && r.a.filter((k) => IS_WORD.test(A[k]!)).length <= 1 && r.a.map((k) => A[k]!).join("").length <= 12) {
        prev.a.push(...r.a, ...next.a);
        prev.b.push(...r.b, ...next.b);
        i++;
        changed = true;
        continue;
      }
      if (r.kind === "chg" && prev?.kind === "chg") {
        prev.a.push(...r.a);
        prev.b.push(...r.b);
        continue;
      }
      out.push({ kind: r.kind, a: [...r.a], b: [...r.b] });
    }
    list = out;
  }
  slideToBoundaries(list, A, B);
  return list;
}

/**
 * A pure insertion (or deletion) between two equal runs can often sit in several equivalent places ("…\n\nפסקה חדשה" vs
 * "חדשה…\n\nפסקה "). Slide it to where a person expects it: starting at a line start, else right after a space.
 * Only equal tokens move, so both texts are still spelled exactly.
 */
function slideToBoundaries(list: Region[], A: string[], B: string[]) {
  for (let i = 1; i < list.length - 1; i++) {
    const r = list[i]!;
    const prev = list[i - 1]!;
    const next = list[i + 1]!;
    if (r.kind !== "chg" || prev.kind !== "eq" || next.kind !== "eq") continue;
    const ins = r.b.length > 0 && r.a.length === 0;
    const del = r.a.length > 0 && r.b.length === 0;
    if (!ins && !del) continue;
    const T = ins ? B : A;
    const run = ins ? r.b : r.a;
    // the changed side's indices of the eq neighbours
    const pSide = ins ? prev.b : prev.a;
    const nSide = ins ? next.b : next.a;
    const pOther = ins ? prev.a : prev.b;
    const nOther = ins ? next.a : next.b;
    const left = () => {
      const s = run[0]!;
      const e = run[run.length - 1]! + 1;
      if (!pSide.length || T[s - 1] !== T[e - 1]) return false;
      pSide.pop();
      const o = pOther.pop()!;
      run.pop();
      run.unshift(s - 1);
      nSide.unshift(e - 1);
      nOther.unshift(o);
      return true;
    };
    const right = () => {
      const s = run[0]!;
      const e = run[run.length - 1]! + 1;
      if (!nSide.length || T[e] !== T[s]) return false;
      nSide.shift();
      const o = nOther.shift()!;
      run.shift();
      run.push(e);
      pSide.push(s);
      pOther.push(o);
      return true;
    };
    const score = () => {
      const s = run[0]!;
      const before = s > 0 ? T[s - 1]! : "\n";
      return (before.includes("\n") ? 4 : 0) + (/^\s+$/.test(before) ? 1 : 0) + (T[run[run.length - 1]!]!.includes("\n") ? 2 : 0);
    };
    let guard = 0;
    while (guard++ < 500 && left());
    let best = score();
    let steps = 0;
    let bestSteps = 0;
    guard = 0;
    while (guard++ < 500 && right()) {
      steps++;
      const sc = score();
      if (sc > best) {
        best = sc;
        bestSteps = steps;
      }
    }
    for (let k = steps; k > bestSteps; k--) left();
  }
}

function charStyles(text: string, segs: Segment[] | null | undefined): Style[] {
  const out: Style[] = [];
  for (const s of segmentsFor(text, segs)) for (let i = 0; i < s.t.length; i++) out.push({ b: s.b, u: s.u, c: s.c });
  while (out.length < text.length) out.push({});
  return out;
}

const sameStyle = (x: Style, y: Style) => !!x.b === !!y.b && !!x.u === !!y.u && (x.c ?? "") === (y.c ?? "");

function toSegs(text: string, styles: Style[], from: number, to: number): Segment[] {
  const out: Segment[] = [];
  for (let i = from; i < to; i++) {
    const s = styles[i] ?? {};
    const last = out[out.length - 1];
    const ch = text[i]!;
    if (last && sameStyle(last, s)) last.t += ch;
    else {
      const seg: Segment = { t: ch };
      if (s.b) seg.b = true;
      if (s.u) seg.u = true;
      if (s.c) seg.c = s.c;
      out.push(seg);
    }
  }
  return out;
}

/** Hebrew description of a formatting change of one run of characters. */
export function formatNote(before: Style, after: Style): string {
  const parts: string[] = [];
  if (!before.b && after.b) parts.push("נוספה הדגשה");
  if (before.b && !after.b) parts.push("הוסרה הדגשה");
  if (!before.u && after.u) parts.push("נוסף קו תחתון");
  if (before.u && !after.u) parts.push("הוסר קו תחתון");
  if ((before.c ?? "") !== (after.c ?? "")) parts.push(after.c ? (before.c ? "שונה הצבע" : "נוסף צבע") : "הוסר הצבע");
  return parts.join(", ") || "שינוי עיצוב";
}

const countWords = (toks: string[]) => toks.filter((t) => IS_WORD.test(t)).length;

/** Compares two versions of a text (each with its optional formatting segments). */
export function diffText(oldText: string | null | undefined, oldSegs: Segment[] | null | undefined, newText: string | null | undefined, newSegs: Segment[] | null | undefined): TextDiff {
  const a = oldText ?? "";
  const b = newText ?? "";
  const sa = charStyles(a, oldSegs);
  const sb = charStyles(b, newSegs);
  const ta = tokenize(a);
  const tb = tokenize(b);
  const A = ta.map((t) => t.t);
  const B = tb.map((t) => t.t);
  const ops = diffRange(A, B, 0, A.length, 0, B.length);
  const pieces: DiffPiece[] = [];
  let change = -1;
  let wordsAdded = 0;
  let wordsRemoved = 0;
  let formatChanges = 0;
  const span = (T: Tok[], idx: number[]): [number, number] => (idx.length ? [T[idx[0]!]!.at, T[idx[idx.length - 1]!]!.at + T[idx[idx.length - 1]!]!.t.length] : [0, 0]);

  for (const r of regions(ops, A, B)) {
    if (r.kind === "chg") {
      change++;
      // the indices of one change are contiguous in each text (the fold only joins neighbours)
      const [x0, x1] = span(ta, r.a);
      const [y0, y1] = span(tb, r.b);
      if (x1 > x0) pieces.push({ kind: "del", segs: toSegs(a, sa, x0!, x1!), change });
      if (y1 > y0) pieces.push({ kind: "ins", segs: toSegs(b, sb, y0!, y1!), change });
      wordsRemoved += countWords(r.a.map((k) => A[k]!));
      wordsAdded += countWords(r.b.map((k) => B[k]!));
      continue;
    }
    // equal words: split where the formatting differs
    const [x0] = span(ta, r.a);
    const [y0, y1] = span(tb, r.b);
    let run: { fmt: boolean; from: number; note?: string } | null = null;
    let lastFmtChange: number | null = null;
    const flush = (to: number) => {
      if (!run || to <= run.from) return;
      if (run.fmt) {
        // a format change right after another (only spaces between) belongs to the same change place
        if (lastFmtChange === null) {
          change++;
          formatChanges++;
          lastFmtChange = change;
        }
        pieces.push({ kind: "fmt", segs: toSegs(b, sb, run.from, to), note: run.note, change: lastFmtChange });
      } else {
        if (b.slice(run.from, to).trim()) lastFmtChange = null;
        pieces.push({ kind: "eq", segs: toSegs(b, sb, run.from, to) });
      }
    };
    // per character: the formatting change (a note) or null. Spaces carry no visible formatting: a space takes part in a
    // change only when the words on both sides of it changed the same way ("חתימת המחבר" made bold = one change)
    const len = y1! - y0!;
    const st: (string | null)[] = new Array(len).fill(null);
    for (let k = 0; k < len; k++) {
      const before = sa[x0! + k] ?? {};
      const after = sb[y0! + k] ?? {};
      if (/\S/.test(b[y0! + k]!) && !sameStyle(before, after)) st[k] = formatNote(before, after);
    }
    for (let k = 0; k < len; k++) {
      if (/\S/.test(b[y0! + k]!) || st[k]) continue;
      let p = k - 1;
      while (p >= 0 && !/\S/.test(b[y0! + p]!)) p--;
      let n = k + 1;
      while (n < len && !/\S/.test(b[y0! + n]!)) n++;
      if (p >= 0 && n < len && st[p] && st[p] === st[n]) st[k] = st[p]!;
    }
    for (let k = 0; k < len; k++) {
      const note = st[k] ?? undefined;
      const fmt = !!note;
      if (!run || run.fmt !== fmt || (fmt && run.note !== note)) {
        flush(y0! + k);
        run = { fmt, from: y0! + k, note };
      }
    }
    flush(y1!);
  }
  const merged = mergePieces(pieces);
  return { pieces: merged, changed: merged.some((p) => p.kind !== "eq"), changeCount: change + 1, wordsAdded, wordsRemoved, formatChanges };
}

function mergePieces(pieces: DiffPiece[]): DiffPiece[] {
  const out: DiffPiece[] = [];
  for (const p of pieces) {
    const last = out[out.length - 1];
    if (last && last.kind === p.kind && last.change === p.change && last.note === p.note) {
      last.segs = [...last.segs, ...p.segs];
    } else out.push({ ...p, segs: [...p.segs] });
  }
  return out;
}

export const piecesText = (pieces: DiffPiece[], side: "old" | "new") =>
  pieces
    .filter((p) => p.kind === "eq" || p.kind === "fmt" || p.kind === (side === "old" ? "del" : "ins"))
    .map((p) => p.segs.map((s) => s.t).join(""))
    .join("");

export interface DiffRow {
  pieces: DiffPiece[];
  changed: boolean;
}

/**
 * The diff as lines of the NEW layout (a line break inside unchanged text starts a new row), for the "changes in their
 * context" view: unchanged rows can be folded away, a row with a change is always shown whole.
 */
export function diffRows(diff: TextDiff): DiffRow[] {
  const rows: DiffRow[] = [{ pieces: [], changed: false }];
  for (const p of diff.pieces) {
    if (p.kind !== "eq") {
      rows[rows.length - 1]!.pieces.push(p);
      rows[rows.length - 1]!.changed = true;
      continue;
    }
    // split the unchanged piece at its line breaks, keeping each segment's style
    let cur: Segment[] = [];
    for (const s of p.segs) {
      const parts = s.t.split("\n");
      parts.forEach((part, i) => {
        if (i > 0) {
          if (cur.length) rows[rows.length - 1]!.pieces.push({ kind: "eq", segs: cur });
          cur = [];
          rows.push({ pieces: [], changed: false });
        }
        if (part) cur.push({ ...s, t: part });
      });
    }
    if (cur.length) rows[rows.length - 1]!.pieces.push({ kind: "eq", segs: cur });
  }
  return rows;
}

/** Plain-text equality of two optional texts, with formatting: the "is there any change at all" test of a field. */
export function sameFormattedText(aText: string | null | undefined, aSegs: Segment[] | null | undefined, bText: string | null | undefined, bSegs: Segment[] | null | undefined): boolean {
  if ((aText ?? "") !== (bText ?? "")) return false;
  const x = segmentsFor(aText, aSegs);
  const y = segmentsFor(bText, bSegs);
  const sx = charStyles(aText ?? "", x);
  const sy = charStyles(bText ?? "", y);
  return sx.every((s, i) => sameStyle(s, sy[i]!));
}
