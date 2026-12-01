"use client";

import { useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { diffRows, diffText, type DiffPiece } from "@/lib/text-diff";
import type { Segment } from "@/lib/rich-text";
import { segmentStyle } from "@/components/ui/rich-text";
import { cn } from "@/lib/cn";
import { COMPARE_LEGEND } from "@/lib/version-compare";

/*
 * The colored comparison of two versions of a catalog text ("שינויי המפקיד", and the consignor's own preview).
 * Added words: green background + underline + "נוסף" for screen readers. Removed words: red background + strike-through.
 * Unchanged text: plain. A formatting-only change (bold added / removed …): blue dotted underline + a small label - never
 * shown as deleted and re-added words. Colors are never the only signal (strike-through, underline, labels, legend).
 */

export function DiffLegend({ className, variant = "proposal" }: { className?: string; variant?: "proposal" | "version" }) {
  // "proposal" = the consignor's proposal against the official text; "version" = an old saved version against the current details
  const words = variant === "version" ? { added: COMPARE_LEGEND.added, removed: COMPARE_LEGEND.removed, format: COMPARE_LEGEND.format, same: COMPARE_LEGEND.same } : { added: "נוסף", removed: "נמחק", format: "שינוי עיצוב בלבד", same: "טקסט רגיל — ללא שינוי" };
  return (
    <div className={cn("flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-muted", className)} aria-label="מקרא ההשוואה" data-testid="diff-legend">
      <span className="inline-flex items-center gap-1.5">
        <ins className="rounded-sm bg-green-soft px-1 font-medium text-green-2 no-underline [box-shadow:inset_0_-2px_0_var(--color-green)]">טקסט</ins> {words.added}
      </span>
      <span className="inline-flex items-center gap-1.5">
        <del className="rounded-sm bg-danger-soft px-1 text-danger decoration-danger decoration-[1.5px]">טקסט</del> {words.removed}
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span className="rounded-sm bg-info-soft px-1 text-info underline decoration-dotted decoration-2 underline-offset-4">טקסט</span> {words.format}
      </span>
      <span>{words.same}</span>
    </div>
  );
}

function Segs({ segs }: { segs: Segment[] }) {
  return (
    <>
      {segs.map((s, i) => (
        <span key={i} style={segmentStyle(s)}>
          {s.t}
        </span>
      ))}
    </>
  );
}

function Piece({ p, first }: { p: DiffPiece; first: boolean }) {
  const marker = first && p.change !== undefined ? { "data-change": p.change } : {};
  if (p.kind === "eq") return <Segs segs={p.segs} />;
  if (p.kind === "del")
    return (
      <del {...marker} className="me-1 rounded-sm bg-danger-soft px-0.5 text-danger decoration-danger decoration-[1.5px] [box-decoration-break:clone]" data-diff="del">
        <span className="sr-only">[נמחק: </span>
        <Segs segs={p.segs} />
        <span className="sr-only">]</span>
      </del>
    );
  if (p.kind === "ins")
    return (
      <ins {...marker} className="rounded-sm bg-green-soft px-0.5 font-medium text-green-2 no-underline [box-decoration-break:clone] [box-shadow:inset_0_-2px_0_var(--color-green)]" data-diff="ins">
        <span className="sr-only">[נוסף: </span>
        <Segs segs={p.segs} />
        <span className="sr-only">]</span>
      </ins>
    );
  return (
    <span {...marker} className="rounded-sm bg-info-soft px-0.5 text-ink underline decoration-info decoration-dotted decoration-2 underline-offset-4 [box-decoration-break:clone]" title={p.note} data-diff="fmt">
      <Segs segs={p.segs} />
      <span className="ms-1 inline-block rounded bg-info px-1 align-middle text-[10px] font-medium leading-4 text-white no-underline" aria-label={`שינוי עיצוב: ${p.note}`}>
        {p.note}
      </span>
    </span>
  );
}

/** Rows shown in "changes in context" mode: every changed row, one row of context on each side; the rest folds. */
function visibleRows(changed: boolean[], context = 1) {
  const show = changed.map(() => false);
  changed.forEach((c, i) => {
    if (!c) return;
    for (let k = Math.max(0, i - context); k <= Math.min(changed.length - 1, i + context); k++) show[k] = true;
  });
  return show;
}

export function DiffView({
  before,
  after,
  single = false,
  side,
  large = false,
  className,
  testId,
}: {
  before: { text: string | null; segs?: Segment[] | null };
  after: { text: string | null; segs?: Segment[] | null };
  /** a one-line field (the headline): no folding, no navigation */
  single?: boolean;
  /** one side of a side-by-side comparison: "old" = the old text with what was removed marked, "new" = the new text with what was added marked (no folding) */
  side?: "old" | "new";
  /** the reading size of the catalog headline / description (version history), larger than the compact review panel */
  large?: boolean;
  className?: string;
  testId?: string;
}) {
  const diff = useMemo(() => diffText(before.text, before.segs, after.text, after.segs), [before.text, before.segs, after.text, after.segs]);
  const rows = useMemo(() => diffRows(diff), [diff]);
  const [full, setFull] = useState(false);
  const [at, setAt] = useState(-1);
  const box = useRef<HTMLDivElement>(null);
  const show = useMemo(() => visibleRows(rows.map((r) => r.changed)), [rows]);
  // where each change place starts (navigation target)
  const firstOf = useMemo(() => {
    const m = new Map<number, string>();
    rows.forEach((r, i) => r.pieces.forEach((p, k) => p.change !== undefined && !m.has(p.change) && m.set(p.change, `${i}:${k}`)));
    return m;
  }, [rows]);
  const folded = !single && !full && show.some((s) => !s);

  function go(dir: 1 | -1) {
    if (!diff.changeCount) return;
    const next = at < 0 ? (dir === 1 ? 0 : diff.changeCount - 1) : (at + dir + diff.changeCount) % diff.changeCount;
    setAt(next);
    const el = box.current?.querySelector(`[data-change="${next}"]`) as HTMLElement | null;
    if (!el) {
      // a folded row: unfold, then go there
      setFull(true);
      requestAnimationFrame(() => (box.current?.querySelector(`[data-change="${next}"]`) as HTMLElement | null)?.scrollIntoView({ block: "center", behavior: "smooth" }));
      return;
    }
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.animate?.([{ outline: "2px solid var(--color-ink)" }, { outline: "2px solid transparent" }], { duration: 1200 });
  }

  const empty = side === "old" ? !before.text : side === "new" ? !after.text : !before.text && !after.text;
  if (side) {
    const shownPieces = diff.pieces.filter((p) => p.kind === "eq" || p.kind === "fmt" || p.kind === (side === "old" ? "del" : "ins"));
    return (
      <div className={cn("min-w-0", className)} data-testid={testId}>
        <div dir="rtl" className={cn("whitespace-pre-wrap break-words text-[14px] leading-[1.9] text-ink", large && "text-[16px] leading-[2]", single && (large ? "text-[21px] font-semibold leading-snug" : "text-[15px] font-medium"))}>
          {empty ? <span className="text-faint">(ריק)</span> : shownPieces.map((p, i) => <Piece key={i} p={p} first={false} />)}
        </div>
      </div>
    );
  }
  const summary = [
    diff.wordsAdded ? `נוספו ${diff.wordsAdded} מילים` : null,
    diff.wordsRemoved ? `נמחקו ${diff.wordsRemoved} מילים` : null,
    diff.formatChanges ? `${diff.formatChanges} שינויי עיצוב` : null,
  ].filter(Boolean);

  return (
    <div className={cn("min-w-0", className)} data-testid={testId}>
      {!single && diff.changed && (
        <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-muted">
          <span>
            <span className="num font-medium text-ink-2">{diff.changeCount}</span> {diff.changeCount === 1 ? "מקום שהשתנה" : "מקומות שהשתנו"}
            {summary.length > 0 && <> · {summary.join(" · ")}</>}
          </span>
          {diff.changeCount > 1 && (
            <span className="inline-flex items-center gap-0.5">
              <button type="button" className="inline-flex h-6 items-center gap-0.5 rounded px-1.5 hover:bg-stone" onClick={() => go(-1)} aria-label="השינוי הקודם">
                <ChevronUp className="size-3.5" /> הקודם
              </button>
              <button type="button" className="inline-flex h-6 items-center gap-0.5 rounded px-1.5 hover:bg-stone" onClick={() => go(1)} aria-label="השינוי הבא">
                <ChevronDown className="size-3.5" /> הבא
              </button>
            </span>
          )}
          {(folded || full) && show.some((s) => !s) && (
            <button type="button" className="ms-auto rounded px-1.5 py-0.5 font-medium text-ink-2 underline-offset-2 hover:underline" onClick={() => setFull((f) => !f)}>
              {full ? "הצגת השינויים בהקשר בלבד" : "הצגת השוואה מלאה"}
            </button>
          )}
        </div>
      )}
      <div ref={box} dir="rtl" className={cn("whitespace-pre-wrap break-words text-[14px] leading-[1.9] text-ink", large && "text-[16px] leading-[2]", single && (large ? "text-[21px] font-semibold leading-snug" : "text-[15px] font-medium"))}>
        {empty ? (
          <span className="text-faint">(ריק)</span>
        ) : single ? (
          diff.pieces.map((p, i) => <Piece key={i} p={p} first={i === 0 || diff.pieces[i - 1]!.change !== p.change} />)
        ) : (
          rows.map((r, i) => {
            if (!full && !show[i]) {
              // the first hidden row of a run shows how many are folded
              if (i > 0 && !show[i - 1]) return null;
              let n = 0;
              while (i + n < rows.length && !show[i + n]) n++;
              return (
                <button key={i} type="button" onClick={() => setFull(true)} className="my-1 block w-full rounded border border-dashed border-rule-strong py-0.5 text-center text-[12px] text-muted hover:bg-stone-2">
                  ··· {n === 1 ? "שורה אחת ללא שינוי" : `${n} שורות ללא שינוי`} ···
                </button>
              );
            }
            return (
              <div key={i} className={cn("min-h-[1.9em]", r.changed && "rounded-sm")}>
                {r.pieces.map((p, k) => (
                  <Piece key={k} p={p} first={p.change !== undefined && firstOf.get(p.change) === `${i}:${k}`} />
                ))}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
