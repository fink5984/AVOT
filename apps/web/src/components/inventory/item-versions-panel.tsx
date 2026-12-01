"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { ChevronDown, ChevronUp, Eye, History } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge, type Tone } from "@/components/ui/badge";
import { Panel } from "@/components/ui/misc";
import { useToast } from "@/components/ui/toast";
import { VersionViewDialog } from "./version-view-dialog";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { fmt } from "@/i18n";
import { FIELD_LABEL, type VersionField, type VersionViewMode } from "@/lib/version-compare";
import type { DetailsVersionsState, DetailsVersionView } from "@/server/services/item-versions";

/*
 * "גרסאות הספר": the whole history of the book's details - every change (a person's edit, an AI addition or analysis, a
 * consignor's correction, a restore) and every approval. A version is always looked at FIRST - beside the current
 * details, word by word, or in full - and only then, on an explicit click, "החזרה לגרסה זו" swaps it in. The details it
 * replaces stay in the history, so the swap can be reverted the same way.
 */

const PAGE = 15;
function tone(v: DetailsVersionView): Tone {
  if (v.kind === "APPROVED") return "green";
  if (v.source === "ai_addition" || v.source === "ai_analysis" || v.source === "ai_apply") return "info";
  if (v.source === "restore" || v.source === "ai_undo" || v.source === "rewrite_undo") return "warn";
  return "neutral";
}

export function ItemVersionsPanel({ itemId, detailsVersion, canRestore, bookLabel }: { itemId: string; detailsVersion: number; canRestore: boolean; bookLabel?: string }) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<DetailsVersionsState | null>(null);
  const [loading, setLoading] = useState(false);
  const [viewing, setViewing] = useState<DetailsVersionView | null>(null);
  const [mode, setMode] = useState<VersionViewMode>("compare");
  const [busy, setBusy] = useState(false);
  const [onlyApproved, setOnlyApproved] = useState(false);
  const [limit, setLimit] = useState(PAGE);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setState(await api<DetailsVersionsState>(`/api/inventory/${itemId}/versions`));
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [itemId, toast]);

  // open: load; the details changed (a save, a restore, an AI result): reload what is shown
  useEffect(() => {
    if (open) void load();
  }, [open, detailsVersion, load]);

  // the version being viewed follows a reload (its "same as now" state may have changed)
  useEffect(() => {
    if (viewing && state) setViewing(state.versions.find((v) => v.id === viewing.id) ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  async function restore(v: DetailsVersionView) {
    if (!state) return;
    const approvedNote = state.reviewStatus === "APPROVED" ? " הספר מאושר כעת: האישור יבוטל, וצריך יהיה לאשר שוב." : "";
    if (!window.confirm(`להחליף את הפרטים הנוכחיים בגרסה זו (${v.label}, ${fmt.dateTime(new Date(v.at))})?\nהפרטים הנוכחיים נשמרים בהיסטוריה, ואפשר יהיה לחזור אליהם.${approvedNote}`)) return;
    setBusy(true);
    try {
      const r = await api<{ fields: string[]; formatChanged: boolean }>(`/api/inventory/${itemId}/versions/${v.id}/restore`, { method: "POST", json: { detailsVersion: state.detailsVersion } });
      toast.success(r.fields.length ? `הגרסה הוחזרה (${r.fields.length} שדות)` : "הגרסה הוחזרה (עיצוב הטקסט)");
      setViewing(null);
      router.refresh();
      await load();
    } catch (err) {
      toast.error(errorMessage(err));
      await load();
    } finally {
      setBusy(false);
    }
  }

  const all = state?.versions ?? [];
  const list = onlyApproved ? all.filter((v) => v.kind === "APPROVED") : all;
  const current = state?.current ?? null;

  return (
    <Panel
      title={
        <span className="inline-flex items-center gap-2">
          <History className="size-4 text-muted" aria-hidden />
          היסטוריית גרסאות{bookLabel ? ` · ${bookLabel}` : ""}
          {state && <span className="num text-[12px] font-normal text-muted">({all.length})</span>}
        </span>
      }
      actions={
        <Button size="sm" variant="ghost" icon={open ? <ChevronUp /> : <ChevronDown />} onClick={() => setOpen((o) => !o)} aria-expanded={open} data-testid="versions-toggle">
          {open ? "הסתרה" : "הצגה"}
        </Button>
      }
    >
      {open && (
        <div className="px-5 py-3" data-testid="versions-list">
          <p className="mb-3 text-[12.5px] text-muted">כל שינוי בפרטי הספר נשמר כאן - עריכה ידנית, הוספת מידע או ניתוח ב-AI, תיקון מפקיד - וכל אישור. אפשר לצפות בכל גרסה ולהשוות אותה לפרטים הנוכחיים לפני שמחזירים אותה. בהחזרה, הפרטים הנוכחיים נשארים בהיסטוריה.</p>
          {state && all.length > 0 && (
            <div className="mb-2 inline-flex rounded-md border border-rule p-0.5" role="tablist" aria-label="סינון הגרסאות">
              {(
                [
                  [false, `כל השינויים (${all.length})`],
                  [true, `מאושרות בלבד (${all.filter((v) => v.kind === "APPROVED").length})`],
                ] as const
              ).map(([value, label]) => (
                <button key={String(value)} type="button" role="tab" aria-selected={onlyApproved === value} className={cn("rounded px-3 py-1 text-[12.5px]", onlyApproved === value ? "bg-ink text-paper" : "text-ink-2 hover:bg-stone")} onClick={() => setOnlyApproved(value)}>
                  {label}
                </button>
              ))}
            </div>
          )}
          {loading && !state && <p className="text-[13px] text-muted">טוען…</p>}
          {state && !all.length && <p className="text-[13px] text-muted">עדיין אין גרסאות שמורות לספר הזה. גרסה נשמרת בכל שינוי של הפרטים ובכל אישור.</p>}
          <ul className="divide-y divide-rule">
            {list.slice(0, limit).map((v) => (
              <li key={v.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-2.5" data-testid="version-row" data-kind={v.kind}>
                <Badge tone={tone(v)}>{v.kind === "APPROVED" ? "מאושרת" : v.label}</Badge>
                <span className="text-[13px] text-ink">{fmt.dateTime(new Date(v.at))}</span>
                {v.userName && <span className="text-[13px] text-ink-2">{v.kind === "APPROVED" ? `אישר: ${v.userName}` : v.userName}</span>}
                {v.kind === "EDIT" && v.stepFields.length > 0 && <span className="text-[12px] text-muted">שונו: {v.stepFields.map((f) => FIELD_LABEL[f as VersionField]).join(", ")}</span>}
                {v.isCurrentApproval ? (
                  <Badge tone="info" dot={false}>
                    האישור הנוכחי
                  </Badge>
                ) : v.isCurrent ? (
                  <Badge tone="info" dot={false}>
                    זהה לפרטים הנוכחיים
                  </Badge>
                ) : null}
                {v.reconstructed && <span className="text-[12px] text-muted" title="נשמרה לפני שהגרסאות נשמרו אוטומטית, ושוחזרה מיומן הפעולות">מיומן הפעולות</span>}
                <span className="ms-auto flex items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={<Eye />}
                    onClick={() => {
                      setMode(v.isCurrent ? "old" : "compare");
                      setViewing(v);
                    }}
                  >
                    צפייה והשוואה
                  </Button>
                </span>
              </li>
            ))}
          </ul>
          {list.length > limit && (
            <Button size="sm" variant="ghost" className="mt-2" onClick={() => setLimit((l) => l + PAGE)}>
              הצגת עוד ({list.length - limit})
            </Button>
          )}
        </div>
      )}

      <VersionViewDialog
        viewing={viewing}
        state={state}
        mode={mode}
        onMode={setMode}
        onClose={() => setViewing(null)}
        canRestore={canRestore}
        busy={busy}
        onRestore={(v) => void restore(v)}
      />
    </Panel>
  );
}
