"use client";

import { ChevronDown, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { DiffLegend, DiffView } from "@/components/consignor-changes/diff-view";
import { segmentStyle } from "@/components/ui/rich-text";
import { cn } from "@/lib/cn";
import { fmt, t } from "@/i18n";
import type { Segment } from "@/lib/rich-text";
import { EXTRA_FIELDS, FIELD_LABEL, LONG_FIELDS, MAIN_FIELDS, changedExtraFields, compareSides, fieldChanged, versionDescriptionSegs, type ExtraField, type VersionField, type VersionTextState, type VersionViewMode } from "@/lib/version-compare";
import type { DetailsVersionsState, DetailsVersionView } from "@/server/services/item-versions";

/*
 * Reading one saved version of a book's details, the way a catalog entry is read: the type of the version, who and when,
 * then the catalog headline and description - large, in the middle. Every other field is under a folded
 * "פרטים ביבליוגרפיים נוספים" (closed by default; in a comparison its title says how many of them changed).
 *
 * Three views of the same two versions - the OLD one (the one opened) and the CURRENT details of the book:
 *   compare  what changed FROM the old version TO now (green = added since, red struck = was there and is gone now)
 *   old      the old version in full, no marks
 *   side     the old version beside the current details, each with its own marks
 * The direction never depends on what a restore would do (lib/version-compare.ts). Restoring itself is unchanged.
 */

const MODES: [VersionViewMode, string][] = [
  ["compare", "השוואה לגרסה הנוכחית"],
  ["old", "הגרסה הישנה בשלמותה"],
  ["side", "זו לצד זו"],
];

const shown = (f: VersionField, v: string | null) => (f === "itemType" && v ? (t.itemType[v as keyof typeof t.itemType] ?? v) : v);

function Formatted({ text, segs }: { text: string | null; segs: Segment[] | null }) {
  if (!text) return <span className="text-faint">(ריק)</span>;
  if (!segs) return <>{text}</>;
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

const dateHe = (iso: string) => fmt.dateTime(new Date(iso));

/** "who and when" of a saved state: a person's edit, an approval, an AI step. */
function who(v: DetailsVersionView) {
  if (v.kind === "APPROVED") return v.userName ? `אושרה על ידי ${v.userName}` : "אושרה";
  if (v.source === "ai_analysis" || v.source === "ai_apply") return v.userName ? `${v.label} · ${v.userName}` : v.label;
  return v.userName ? `נערכה על ידי ${v.userName}` : v.label;
}

function MetaCell({ title, v, fallback, testId }: { title: string; v: DetailsVersionView | null; fallback?: string; testId: string }) {
  return (
    <div className="min-w-0 rounded-md border border-rule bg-stone-2 px-3 py-2" data-testid={testId}>
      <div className="text-[11.5px] font-medium text-muted">{title}</div>
      {v ? (
        <>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-ink">
            <Badge tone={v.kind === "APPROVED" ? "green" : "neutral"} dot={false}>
              {v.kind === "APPROVED" ? "גרסה מאושרת" : v.label}
            </Badge>
            <span className="num">{dateHe(v.at)}</span>
          </div>
          <div className="mt-0.5 text-[12.5px] text-ink-2">{who(v)}</div>
        </>
      ) : (
        <div className="mt-0.5 text-[13px] text-ink-2">{fallback}</div>
      )}
    </div>
  );
}

export function VersionViewDialog({
  viewing,
  state,
  mode,
  onMode,
  onClose,
  canRestore,
  busy,
  onRestore,
}: {
  viewing: DetailsVersionView | null;
  state: DetailsVersionsState | null;
  mode: VersionViewMode;
  onMode: (m: VersionViewMode) => void;
  onClose: () => void;
  canRestore: boolean;
  busy: boolean;
  onRestore: (v: DetailsVersionView) => void;
}) {
  const current = state?.current ?? null;
  const old: VersionTextState | null = viewing ? { values: viewing.values, descriptionSegs: viewing.descriptionSegs, formatKnown: viewing.formatKnown } : null;
  const now: VersionTextState | null = current ? { values: current.values, descriptionSegs: current.descriptionSegs, formatKnown: true } : null;
  // the saved state that is the current details (when there is one): who made the current text and when
  const currentMeta = state?.versions.find((v) => v.isCurrent) ?? null;
  const sameAsNow = !!viewing?.isCurrent;
  const effective: VersionViewMode = sameAsNow ? "old" : mode;

  const extraChanged = old && now ? changedExtraFields(old, now) : [];
  const extraShown = old ? EXTRA_FIELDS.filter(([f]) => old.values[f] || (now && now.values[f])) : [];

  return (
    <Dialog
      open={!!viewing}
      onClose={onClose}
      title={viewing ? `${viewing.kind === "APPROVED" ? "גרסה מאושרת" : viewing.label} · ${dateHe(viewing.at)}` : ""}
      width="xl"
      className="sm:max-w-5xl"
      footer={
        viewing && (
          <>
            <Button onClick={onClose}>סגירה</Button>
            {canRestore && !viewing.isCurrent && (
              <Button variant="primary" icon={<RotateCcw />} loading={busy} onClick={() => onRestore(viewing)} data-testid="version-restore">
                החזרה לגרסה זו
              </Button>
            )}
            {canRestore && !viewing.isCurrent && <span className="text-[12px] text-muted">ההחזרה מחליפה את הפרטים הנוכחיים, והם נשמרים בהיסטוריה.</span>}
          </>
        )
      }
    >
      {viewing && old && now && (
        <div className="space-y-4" data-testid="version-view" data-mode={effective}>
          <div className={cn("grid gap-2", effective === "old" || sameAsNow ? "sm:grid-cols-1" : "sm:grid-cols-2")}>
            <MetaCell testId="version-meta-old" title={sameAsNow ? "הגרסה שנפתחה" : "הגרסה הישנה"} v={viewing} />
            {!sameAsNow && effective !== "old" && <MetaCell testId="version-meta-current" title="הגרסה הנוכחית" v={currentMeta} fallback="הפרטים הנוכחיים של הספר (עוד לא נשמרו כגרסה נפרדת)" />}
          </div>

          {sameAsNow ? (
            <p className="text-[12.5px] text-muted">הגרסה זהה לפרטים הנוכחיים של הספר, ולכן אין מה להשוות.</p>
          ) : (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <div className="inline-flex flex-wrap rounded-md border border-rule p-0.5" role="tablist" aria-label="אופן התצוגה">
                {MODES.map(([m, label]) => (
                  <button key={m} type="button" role="tab" aria-selected={mode === m} data-testid={`version-mode-${m}`} className={cn("rounded px-3 py-1 text-[13px]", mode === m ? "bg-ink text-paper" : "text-ink-2 hover:bg-stone")} onClick={() => onMode(m)}>
                    {label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {effective === "compare" && <DiffLegend variant="version" />}
          {effective === "compare" && <p className="-mt-2 text-[12px] text-muted">השינויים מוצגים מהגרסה הישנה אל הגרסה הנוכחית.</p>}
          {effective === "old" && !sameAsNow && <p className="-mt-2 text-[12px] text-muted">הגרסה הישנה כפי שנשמרה, ללא סימוני שינויים.</p>}
          {effective === "side" && (
            <div className="-mt-2 space-y-1">
              <p className="text-[12px] text-muted">בצד הימני הגרסה הישנה, בשמאלי הפרטים הנוכחיים. בכל צד מסומן רק מה שנבדל מהצד השני.</p>
              <DiffLegend variant="version" />
            </div>
          )}
          {!viewing.formatKnown && (
            <p className="rounded-md border border-warn/40 bg-warn-soft px-3 py-2 text-[12.5px] text-ink" data-testid="version-format-unknown">
              בגרסה זו לא נשמרו ההדגשות והעיצוב של התיאור: היא נשמרה לפני שההדגשות נשמרו, והן לא נרשמו ביומן הפעולות. הטקסט מוצג בלי הדגשות, ובהחזרה הוא יחזור כמות שהוא, אלא אם התיאור זהה לנוכחי.
            </p>
          )}
          {viewing.reconstructed && <p className="text-[12px] text-muted">הגרסה שוחזרה מיומן הפעולות (היא נשמרה לפני שהגרסאות נשמרו אוטומטית).</p>}

          {/* the catalog headline and description: the reading area */}
          <article className="space-y-5 rounded-lg border border-rule bg-paper px-5 py-5 sm:px-8" data-testid="version-catalog">
            {MAIN_FIELDS.map(([f, label]) => {
              const sides = compareSides(f, old, now);
              const isHead = f === "catalogHeadline";
              const changed = fieldChanged(f, old, now);
              return (
                <section key={f} data-field={f} data-changed={changed ? "1" : "0"}>
                  <h3 className="mb-1.5 flex items-center gap-2 text-[12px] font-semibold text-muted">
                    {label}
                    {effective === "compare" && changed && <span className="rounded bg-stone px-1.5 text-[11px] font-medium text-ink-2">השתנה</span>}
                  </h3>
                  {effective === "compare" ? (
                    <DiffView large single={isHead} before={sides.before} after={sides.after} testId={`version-${f}`} />
                  ) : effective === "side" ? (
                    <div className="grid gap-4 md:grid-cols-2">
                      <div className="min-w-0">
                        <div className="mb-1 text-[11.5px] font-medium text-muted">הגרסה הישנה</div>
                        <DiffView large single={isHead} side="old" before={sides.before} after={sides.after} testId={`version-${f}-old`} />
                      </div>
                      <div className="min-w-0 md:border-s md:border-rule md:ps-4">
                        <div className="mb-1 text-[11.5px] font-medium text-muted">הגרסה הנוכחית</div>
                        <DiffView large single={isHead} side="new" before={sides.before} after={sides.after} testId={`version-${f}-new`} />
                      </div>
                    </div>
                  ) : (
                    <div data-testid={`version-${f}`} className={cn("whitespace-pre-wrap break-words text-ink", isHead ? "text-[21px] font-semibold leading-snug" : "text-[16px] leading-[2]")}>
                      <Formatted text={old.values[f] ?? null} segs={f === "catalogDescription" ? versionDescriptionSegs(old, now) : null} />
                    </div>
                  )}
                </section>
              );
            })}
          </article>

          {/* everything else, folded */}
          <details className="group rounded-lg border border-rule" data-testid="version-extra">
            <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-2.5 text-[13.5px] font-medium text-ink hover:bg-stone-2">
              <ChevronDown className="size-4 text-muted transition-transform group-open:rotate-180" aria-hidden />
              פרטים ביבליוגרפיים נוספים
              {effective === "compare" && !sameAsNow && (
                <span className={cn("rounded-full px-2 py-0.5 text-[11.5px] font-medium", extraChanged.length ? "bg-warn-soft text-ink" : "bg-stone text-muted")} data-testid="version-extra-count">
                  {extraChanged.length === 0 ? "ללא שינוי" : extraChanged.length === 1 ? "שדה אחד השתנה" : `${extraChanged.length} שדות השתנו`}
                </span>
              )}
            </summary>
            <div className="space-y-3 border-t border-rule px-4 py-3">
              {extraShown.length === 0 && <p className="text-[13px] text-muted">אין פרטים נוספים בגרסה הזו.</p>}
              {extraShown.map(([f, label]) => (
                <ExtraRow key={f} f={f} label={label} old={old} now={now} mode={effective} changed={extraChanged.includes(f)} />
              ))}
            </div>
          </details>
          <p className="text-[12px] text-muted">הגרסה כוללת את פרטי הספר והתיאור הקטלוגי (כולל הדגשות). תמונות, מיקום ומחיר אינם חלק מהגרסה.</p>
        </div>
      )}
    </Dialog>
  );
}

function ExtraRow({ f, label, old, now, mode, changed }: { f: ExtraField; label: string; old: VersionTextState; now: VersionTextState; mode: VersionViewMode; changed: boolean }) {
  const long = LONG_FIELDS.has(f);
  const sides = compareSides(f, old, now);
  const map = (x: { text: string | null; segs: Segment[] | null }) => ({ ...x, text: shown(f, x.text) });
  const before = map(sides.before);
  const after = map(sides.after);
  return (
    <div data-field={f} data-changed={changed ? "1" : "0"}>
      <div className="mb-0.5 flex items-center gap-2 text-[12.5px] font-semibold text-ink-2">
        {label || FIELD_LABEL[f]}
        {mode === "compare" && changed && <span className="rounded bg-warn-soft px-1.5 text-[11px] font-medium text-ink">השתנה</span>}
      </div>
      <div className={cn("text-[13.5px] leading-relaxed text-ink", long && "whitespace-pre-wrap")}>
        {mode === "compare" ? (
          changed ? <DiffView single={!long} before={before} after={after} /> : <Formatted text={after.text ?? before.text} segs={null} />
        ) : mode === "side" ? (
          <div className="grid gap-3 md:grid-cols-2">
            <DiffView single={!long} side="old" before={before} after={after} />
            <div className="md:border-s md:border-rule md:ps-4">
              <DiffView single={!long} side="new" before={before} after={after} />
            </div>
          </div>
        ) : (
          <Formatted text={before.text} segs={null} />
        )}
      </div>
    </div>
  );
}
