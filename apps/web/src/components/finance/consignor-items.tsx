"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ImageOff, LayoutGrid, Library, List, Lock, Percent, RotateCcw, Scale, Trash2, X } from "lucide-react";
import { Button, IconButton } from "@/components/ui/button";
import { Badge, CommercialStatusBadge, PhotoStatusBadge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/field";
import { EmptyState } from "@/components/ui/misc";
import { useToast } from "@/components/ui/toast";
import { HouseMark } from "@/components/house-mark";
import { ConsignorChangeBadge } from "@/components/consignor-changes/pending-badge";
import { RowThumb } from "@/app/(app)/inventory/inventory-client";
import { ApiError, api, errorMessage } from "@/lib/api";
import { formatRate } from "@/lib/commission";
import { cn } from "@/lib/cn";
import { t } from "@/i18n";
import type { ConsignorItemRow } from "@/server/finance/commissions";
import type { BulkPreview, BulkResult } from "@/server/finance/commissions";
import { CommissionBadge, newOpId, RateField, validRate } from "./shared";
import { LotTermsDialog } from "./lot-terms-dialog";

type Action = "SET" | "DEFAULT" | "REMOVE";
type Selection = { ids: string[] } | { all: true; filter: Record<string, string>; exclude: string[] };

export interface ItemPerms {
  view: boolean;
  edit: boolean;
  correct: boolean;
}

export function ConsignorItems({
  consignorId,
  items,
  total,
  filter,
  view,
  viewHref,
  perms,
  defaultRate,
}: {
  consignorId: string;
  items: ConsignorItemRow[];
  total: number;
  /** the filter of the address, for "all matching" */
  filter: Record<string, string>;
  view: "grid" | "list";
  viewHref: { grid: string; list: string };
  perms: ItemPerms;
  defaultRate: string | null;
}) {
  const router = useRouter();
  const [picked, setPicked] = useState<Set<string>>(new Set());
  /** "all matching the filter, except these" */
  const [allMatching, setAllMatching] = useState(false);
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [action, setAction] = useState<Action | null>(null);
  const [lotId, setLotId] = useState<string | null>(null);

  // another search is another set of books: a selection never carries over to it
  const key = JSON.stringify(filter);
  useEffect(() => clear(), [key]);
  function clear() {
    setPicked(new Set());
    setAllMatching(false);
    setExcluded(new Set());
  }

  const isOn = (id: string) => (allMatching ? !excluded.has(id) : picked.has(id));
  const flip = (set: Set<string>, id: string) => {
    const n = new Set(set);
    if (n.has(id)) n.delete(id);
    else n.add(id);
    return n;
  };
  const toggle = (id: string) => (allMatching ? setExcluded((s) => flip(s, id)) : setPicked((s) => flip(s, id)));
  const count = allMatching ? total - excluded.size : picked.size;
  const pageAll = items.length > 0 && items.every((i) => isOn(i.id));
  function togglePage() {
    if (allMatching) return clear();
    setPicked((s) => {
      const n = new Set(s);
      for (const i of items) if (pageAll) n.delete(i.id);
      else n.add(i.id);
      return n;
    });
  }
  const selection: Selection = useMemo(() => (allMatching ? { all: true, filter, exclude: [...excluded] } : { ids: [...picked] }), [allMatching, filter, excluded, picked]);
  const selectable = perms.edit;

  const box = (i: ConsignorItemRow, className: string) =>
    selectable && <input type="checkbox" checked={isOn(i.id)} onChange={() => toggle(i.id)} aria-label={`בחירת ${i.inventoryNumber}`} className={cn("accent-[var(--color-ink)]", className)} />;

  const where = (i: ConsignorItemRow) =>
    i.assignment === null && i.soldIn ? (
      <Link href={`/lots/${i.soldIn.lotId}`} className="relative z-10 text-ink-2 hover:underline">
        נמכר ב{i.soldIn.house}, קטלוג <span className="num">{i.soldIn.catalogNumber}</span> · פריט <span className="num">{i.soldIn.lotNumber}</span>
      </Link>
    ) : i.assignment === null ? (
      <span className="text-faint">ללא קטלוג</span>
    ) : "hidden" in i.assignment ? (
      <span className="text-muted">משויך לבית מכירות אחר</span>
    ) : (
      <span className="flex flex-wrap items-center gap-x-1.5">
        <HouseMark name={i.assignment.house.name} color={i.assignment.house.accentColor} className="text-[12px]" />
        <Link href={`/lots/${i.assignment.lotId}`} className="relative z-10 hover:underline">
          קטלוג <span className="num">{i.assignment.catalog.number}</span> · פריט <span className="num">{i.assignment.lotNumber}</span>
        </Link>
      </span>
    );

  const money = (i: ConsignorItemRow) =>
    i.commission && (
      <span className="inline-flex flex-wrap items-center gap-1" data-testid="commission">
        <CommissionBadge rate={i.commission.rate} source={i.commission.source} />
        {i.commission.locked && (
          <span title={i.commission.locked} aria-label={i.commission.locked} className="text-muted">
            <Lock className="size-3.5" />
          </span>
        )}
        {i.combinedLotId && (
          <button type="button" className="relative z-10 inline-flex items-center gap-1 rounded-full bg-info-soft px-2 py-0.5 text-[11.5px] text-info hover:underline" onClick={() => setLotId(i.combinedLotId)}>
            <Scale className="size-3" />
            לוט משולב
          </button>
        )}
      </span>
    );

  const kind = (i: ConsignorItemRow) => [t.itemType[i.itemType as keyof typeof t.itemType], ...i.categories.slice(0, 2)].join(" · ");

  return (
    <>
      <div className="mb-2 mt-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-3 text-[13px]">
          {selectable && items.length > 0 && (
            <label className="flex cursor-pointer items-center gap-2">
              <input type="checkbox" className="size-4 accent-[var(--color-ink)]" checked={pageAll} onChange={togglePage} data-testid="select-page" />
              בחירת כל המוצגים
            </label>
          )}
          {selectable && !allMatching && pageAll && total > items.length && (
            <button type="button" className="font-medium text-accent-2 underline-offset-2 hover:underline" onClick={() => setAllMatching(true)} data-testid="select-all-matching">
              לבחור את כל <span className="num">{total}</span> הפריטים התואמים
            </button>
          )}
          <span className="text-muted">
            <span className="num">{total}</span> פריטים
          </span>
        </div>
        <div className="flex gap-0.5 rounded-lg bg-stone p-0.5" role="group" aria-label="תצוגה">
          {(["grid", "list"] as const).map((v) => (
            <Link key={v} href={viewHref[v]} scroll={false} aria-current={view === v ? "page" : undefined} aria-label={v === "grid" ? "תצוגת תמונות" : "תצוגת רשימה"} className={cn("flex h-8 w-9 items-center justify-center rounded-md", view === v ? "bg-paper shadow-card ring-1 ring-rule" : "text-muted hover:text-ink")}>
              {v === "grid" ? <LayoutGrid className="size-4" /> : <List className="size-4" />}
            </Link>
          ))}
        </div>
      </div>

      {items.length === 0 ? (
        <div className="card">
          <EmptyState icon={<Library />} title="אין פריטים להצגה">
            אין למפקיד פריטים, או שאף פריט לא מתאים לחיפוש ולסינון.
          </EmptyState>
        </div>
      ) : view === "grid" ? (
        <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-6" aria-label="פריטי המפקיד" data-testid="items-grid">
          {items.map((i) => {
            const photo = i.coverUrl ?? (i.thumbAssetId ? `/api/assets/${i.thumbAssetId}/thumb` : null);
            return (
              <li key={i.id} className={cn("card relative flex flex-col overflow-hidden", isOn(i.id) && "ring-2 ring-ink")} data-testid="item-card">
                <div className="relative aspect-[4/3] bg-stone">
                  {photo ? (
                    <img src={photo} alt="" loading="lazy" decoding="async" className="size-full object-contain" />
                  ) : (
                    <div className="flex size-full flex-col items-center justify-center gap-1 text-faint">
                      <ImageOff className="size-6" />
                      <span className="text-[12px]">טרם צולם</span>
                    </div>
                  )}
                  {selectable && <span className="absolute start-2 top-2 z-10 flex rounded bg-paper/90 p-1 shadow-card">{box(i, "size-5")}</span>}
                </div>
                <div className="flex flex-1 flex-col gap-1.5 p-2.5">
                  <Link href={`/inventory/${i.id}`} className="line-clamp-2 text-[13.5px] font-medium leading-snug after:absolute after:inset-0">
                    {i.title}
                  </Link>
                  <div className="truncate text-[12px] text-muted">
                    <span className="num font-mono">{i.inventoryNumber}</span> · {kind(i)}
                  </div>
                  <div className="flex flex-wrap gap-1">
                    <PhotoStatusBadge status={i.photoStatus} />
                    {i.commercialStatus !== "UNASSIGNED" && <CommercialStatusBadge status={i.commercialStatus} />}
                  </div>
                  <div className="text-[12px]">{where(i)}</div>
                  {perms.view && <div className="mt-auto pt-0.5">{money(i)}</div>}
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="card overflow-hidden" data-testid="items-list">
          <ul className="divide-y divide-rule">
            {items.map((i) => (
              <li key={i.id} className={cn("relative flex items-center gap-3 px-3 py-2 hover:bg-stone-2", isOn(i.id) && "bg-accent-soft/50")} data-testid="item-row">
                {selectable && <span className="relative z-10 flex">{box(i, "size-4")}</span>}
                <RowThumb row={i} photo="size-12" cover="h-12 w-20" box="w-20" />
                <div className="min-w-0 flex-1">
                  <Link href={`/inventory/${i.id}`} className="block truncate text-[13.5px] font-medium after:absolute after:inset-0">
                    {i.title}
                  </Link>
                  <div className="flex flex-wrap items-center gap-x-2 text-[12px] text-muted">
                    <span className="num font-mono">{i.inventoryNumber}</span>
                    <span>{kind(i)}</span>
                    {where(i)}
                    <ConsignorChangeBadge href={i.consignorChange ? `/inventory/${i.id}#consignor-changes` : null} className="relative z-10" />
                  </div>
                </div>
                <div className="hidden gap-1 sm:flex">
                  <PhotoStatusBadge status={i.photoStatus} />
                  {i.commercialStatus !== "UNASSIGNED" && <CommercialStatusBadge status={i.commercialStatus} />}
                </div>
                {perms.view && <div className="shrink-0">{money(i)}</div>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {selectable && count > 0 && (
        <div className="animate-pop fixed inset-x-0 bottom-4 z-30 mx-auto flex w-fit max-w-[calc(100vw-1.5rem)] flex-wrap items-center gap-2 rounded-xl bg-ink py-2 pe-2 ps-4 text-[13.5px] text-paper shadow-pop ring-1 ring-white/10" data-testid="commission-bar">
          <span>
            נבחרו <span className="num font-semibold">{count}</span> פריטים
          </span>
          <Button size="sm" className="border-white/15 bg-white/8 text-paper shadow-none hover:bg-white/14" icon={<Percent />} onClick={() => setAction("SET")} data-testid="bulk-set">
            קביעת עמלת מוכר
          </Button>
          <Button size="sm" className="border-white/15 bg-white/8 text-paper shadow-none hover:bg-white/14" icon={<RotateCcw />} disabled={defaultRate === null} title={defaultRate === null ? "למפקיד אין עמלת ברירת מחדל" : undefined} onClick={() => setAction("DEFAULT")}>
            החזרה לברירת מחדל{defaultRate !== null && <span className="num"> ({formatRate(defaultRate)})</span>}
          </Button>
          <Button size="sm" className="border-white/15 bg-white/8 text-paper shadow-none hover:bg-white/14" icon={<Trash2 />} onClick={() => setAction("REMOVE")}>
            הסרת עמלה
          </Button>
          <IconButton label="ביטול הבחירה" size="sm" className="text-white/60 hover:bg-white/10 hover:text-white" onClick={clear}>
            <X />
          </IconButton>
        </div>
      )}

      {action && (
        <BulkCommissionDialog
          consignorId={consignorId}
          action={action}
          selection={selection}
          defaultRate={defaultRate}
          canCorrect={perms.correct}
          onClose={() => setAction(null)}
          onDone={() => {
            clear();
            setAction(null);
            router.refresh();
          }}
        />
      )}
      <LotTermsDialog lotId={lotId} canEdit={perms.edit} canCorrect={perms.correct} onClose={() => setLotId(null)} onSaved={() => router.refresh()} />
    </>
  );
}

const TITLE: Record<Action, string> = { SET: "קביעת עמלת מוכר", DEFAULT: "החזרה לעמלת ברירת המחדל", REMOVE: "הסרת עמלת מוכר" };

/** Always two steps: the server says what would change (and what cannot, and why), and only then the person confirms. */
function BulkCommissionDialog({ consignorId, action, selection, defaultRate, canCorrect, onClose, onDone }: { consignorId: string; action: Action; selection: Selection; defaultRate: string | null; canCorrect: boolean; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [rate, setRate] = useState("");
  const [correct, setCorrect] = useState(false);
  const [reason, setReason] = useState("");
  const [preview, setPreview] = useState<BulkPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [round, setRound] = useState(0);
  const [opId] = useState(newOpId);

  const correction = correct && reason.trim().length > 1 ? { reason: reason.trim() } : null;
  const ready = (action !== "SET" || validRate(rate)) && (!correct || !!correction);
  const body = { selection, action, rate: action === "SET" ? rate : null, correction };
  const signature = JSON.stringify(body);

  useEffect(() => {
    setPreview(null);
    setError(null);
    if (!ready) return;
    let stale = false;
    const timer = setTimeout(() => {
      void api<BulkPreview>(`/api/finance/consignors/${consignorId}/commissions/preview`, { method: "POST", json: body }).then(
        (p) => !stale && setPreview(p),
        (e) => !stale && setError(errorMessage(e)),
      );
    }, 300);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
    // the signature says everything that changes the answer
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, ready, round]);

  async function apply() {
    if (!preview) return;
    setBusy(true);
    try {
      const r = await api<BulkResult>(`/api/finance/consignors/${consignorId}/commissions`, { method: "POST", json: { ...body, opId, token: preview.token } });
      toast.success(`עודכנו ${r.changed} פריטים`);
      onDone();
    } catch (e) {
      toast.error(errorMessage(e));
      // somebody changed them meanwhile: show the new picture
      if (e instanceof ApiError && e.status === 409) setRound((n) => n + 1);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={TITLE[action]}
      width="lg"
      footer={
        <>
          <Button variant="primary" loading={busy} disabled={!preview || preview.affected === 0} onClick={() => void apply()} data-testid="bulk-confirm">
            אישור{preview ? ` (${preview.affected} פריטים)` : ""}
          </Button>
          <Button onClick={onClose}>ביטול</Button>
        </>
      }
    >
      <div className="space-y-4">
        {action === "SET" && <RateField value={rate} onChange={setRate} autoFocus />}
        {action === "DEFAULT" && (
          <p className="text-[13.5px]">
            הפריטים יקבלו את עמלת ברירת המחדל של המפקיד: <b className="num">{formatRate(defaultRate)}</b>.
          </p>
        )}
        {action === "REMOVE" && <p className="rounded-md bg-warn-soft px-3 py-2 text-[13px] text-warn">הפריטים יסומנו כ״חסרה עמלה״. קטלוג עם פריט כזה לא יוכל להתפרסם סופית. (חסרה עמלה אינה 0%.)</p>}
        {error && (
          <p className="text-[13px] text-danger" role="alert">
            {error}
          </p>
        )}
        {ready && !preview && !error && (
          <p className="text-[13px] text-muted" role="status">
            בודק אילו פריטים ישתנו…
          </p>
        )}
        {preview && (
          <div className="space-y-2 text-[13px]" data-testid="bulk-preview">
            <p>
              נבחרו <b className="num">{preview.selected}</b> · ישתנו <b className="num">{preview.affected}</b>
              {preview.unchanged > 0 && (
                <>
                  {" "}
                  · כבר כך <span className="num">{preview.unchanged}</span>
                </>
              )}
              {action !== "REMOVE" && (
                <>
                  {" "}
                  · העמלה החדשה: <b className="num">{formatRate(preview.rate)}</b>
                </>
              )}
            </p>
            {preview.blocked.length > 0 && (
              <div className="rounded-md border border-warn/40">
                <p className="bg-warn-soft px-3 py-1.5 font-medium text-warn">
                  <span className="num">{preview.blocked.length}</span> פריטים לא ניתן לעדכן, והם יישארו כפי שהם:
                </p>
                <ul className="max-h-44 divide-y divide-rule overflow-y-auto">
                  {preview.blocked.map((b) => (
                    <li key={b.id} className="flex gap-3 px-3 py-1.5">
                      <span className="num font-mono text-[12px]">{b.inventoryNumber}</span>
                      <span className="min-w-0 flex-1 truncate">{b.title}</span>
                      <Badge tone="neutral">{b.reason}</Badge>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
        {canCorrect && (!!preview?.blocked.length || correct) && (
          <div className="space-y-2 border-t border-rule pt-3">
            <label className="flex cursor-pointer items-center gap-2 text-[13px]">
              <input type="checkbox" className="size-4 accent-[var(--color-ink)]" checked={correct} onChange={(e) => setCorrect(e.target.checked)} />
              לתקן גם פריטים נעולים (תיקון מתועד)
            </label>
            {correct && (
              <Field label="סיבת התיקון" required>
                {(p) => <Input {...p} value={reason} onChange={(e) => setReason(e.target.value)} />}
              </Field>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}
