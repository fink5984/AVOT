"use client";

import { useCallback, useEffect, useState } from "react";
import { ChevronDown, Loader2 } from "lucide-react";
import { Badge, type Tone } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox, Select } from "@/components/ui/field";
import { Tabs } from "@/components/ui/tabs";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";
import { stageText } from "@/lib/ai-stages";
import { cn } from "@/lib/cn";
import type { CatalogPrep } from "@/server/services/catalog-prep";
import { ValuationView } from "./valuation-view";

/*
 * "הכנה לקטלוג" on the book screen: collapsed by default (the screen stays simple), a readiness line, highlight and
 * categories, and the estimate. The pictures (close-ups, catalog gallery, cover) are in BookMedia, with the photos.
 */

type Tab = "summary" | "valuation";

export function CatalogPrepPanel({ itemId, stamp, bookLabel }: { itemId: string; /** changes when the page's data changed (details version, AI status): reload */ stamp: string; bookLabel?: string }) {
  const [data, setData] = useState<CatalogPrep | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<Tab>("summary");

  const load = useCallback(async () => {
    try {
      setData(await api<CatalogPrep>(`/api/inventory/${itemId}/prep`));
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [itemId]);
  useEffect(() => {
    void load();
  }, [load, stamp]);

  // while something is still being prepared (the analysis, the check after approval, a queued render) look again
  const busy = !!data && (data.aiActive || data.finalize?.status === "PENDING" || data.design.design?.status === "PENDING" || (data.run?.pipeline === true && data.run.status === "COMPLETED" && !!data.run.progress && !["done", "partial"].includes(data.run.progress.stage)));
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => document.visibilityState === "visible" && void load(), 4000);
    return () => clearInterval(timer);
  }, [busy, load]);

  if (error && !data) return null;
  if (!data) return <div className="card px-5 py-4 text-[13px] text-muted">טוען את ההכנה לקטלוג...</div>;
  if (!data.pipelineEnabled && !data.prepared) return null;

  const design = data.design.design;
  const readiness: { label: string; tone: Tone }[] = [];
  if (busy) readiness.push({ label: data.aiActive || data.run?.status === "COMPLETED" ? stageText(data.run?.status ?? "RUNNING", data.run?.progress) || "בעיבוד" : "מתאים לתוכן המאושר", tone: "info" });
  else if (data.finalize?.status === "NEEDS_ATTENTION") readiness.push({ label: "דורש בדיקה", tone: "warn" });
  else if (data.finalize?.status === "FAILED") readiness.push({ label: "ההתאמה לאחר האישור נכשלה", tone: "danger" });
  else if (data.run?.progress?.stage === "partial") readiness.push({ label: "הסתיים עם מידע חלקי", tone: "warn" });
  else if (data.prepared) readiness.push({ label: "מוכן", tone: "green" });
  if (design?.fresh) readiness.push({ label: "תמונת שער מוכנה", tone: "green" });

  return (
    <section className="card overflow-hidden" data-testid="catalog-prep">
      <button type="button" onClick={() => setOpen((o) => !o)} className="flex min-h-12 w-full flex-wrap items-center justify-between gap-3 px-5 py-2.5 text-start" aria-expanded={open}>
        <span className="flex flex-wrap items-center gap-2">
          <h2 className="text-[14px] font-semibold">הכנה לקטלוג{bookLabel ? ` - ${bookLabel}` : ""}</h2>
          {busy && <Loader2 className="size-3.5 animate-spin text-info" aria-hidden />}
          {readiness.map((r) => (
            <Badge key={r.label} tone={r.tone}>
              {r.label}
            </Badge>
          ))}
        </span>
        <span className="flex items-center gap-3 text-[12.5px] text-muted">
          {data.categories.primary && <span>{data.categories.primary.name}</span>}
          {data.valuation?.status === "OK" && data.valuation.low !== null && (
            <span className="num">
              {data.valuation.low}-{data.valuation.high} {data.valuation.currency}
            </span>
          )}
          <ChevronDown className={cn("size-4 transition-transform", open && "rotate-180")} aria-hidden />
        </span>
      </button>
      {open && (
        <div className="space-y-4 border-t border-rule px-5 py-4">
          <Tabs
            label="הכנה לקטלוג"
            value={tab}
            onChange={setTab}
            items={[
              { value: "summary", label: "היילייט וקטגוריות" },
              ...(data.seesValue ? [{ value: "valuation" as const, label: "הערכת שווי" }] : []),
            ]}
          />
          {data.finalize && data.finalize.notes.length > 0 && (
            <ul className="rounded-md bg-stone-2 px-3 py-2 text-[12.5px] text-ink-2" data-testid="finalize-notes">
              {data.finalize.notes.map((n, i) => (
                <li key={i}>{n}</li>
              ))}
            </ul>
          )}
          {data.run?.progress?.stage === "partial" && data.run.progress.detail && <p className="rounded-md bg-warn-soft px-3 py-2 text-[12.5px] text-warn">{data.run.progress.detail}</p>}
          {tab === "summary" && <Summary itemId={itemId} data={data} onSaved={load} />}
          {tab === "valuation" && (
            <>
              {data.stale.valuation && !data.valuation?.stale && <p className="text-[12.5px] text-warn">{data.stale.valuation}</p>}
              {data.valuation ? <ValuationView v={data.valuation} /> : <p className="py-4 text-center text-[13px] text-muted">עדיין לא בוצעה הערכת שווי.</p>}
            </>
          )}
        </div>
      )}
    </section>
  );
}

function Summary({ itemId, data, onSaved }: { itemId: string; data: CatalogPrep; onSaved: () => void }) {
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [primary, setPrimary] = useState("");
  const [secondary, setSecondary] = useState<string[]>([]);
  const [attributes, setAttributes] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const content = data.categoryList.filter((c) => c.kind === "CONTENT");
  const attrs = data.categoryList.filter((c) => c.kind === "ATTRIBUTE");
  const start = () => {
    setPrimary(data.categories.primary?.id ?? "");
    setSecondary(data.categories.secondary.map((c) => c.id));
    setAttributes(data.categories.attributes.map((c) => c.id));
    setEditing(true);
  };
  const save = async () => {
    setSaving(true);
    try {
      await api(`/api/inventory/${itemId}/categories`, { method: "PUT", json: { primaryId: primary || null, secondaryIds: secondary.filter((s) => s !== primary), attributeIds: attributes } });
      toast.success("הקטגוריות נשמרו");
      setEditing(false);
      onSaved();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };
  const toggle = (list: string[], set: (v: string[]) => void, id: string) => set(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  return (
    <div className="space-y-4 text-[13px]" data-testid="prep-summary">
      <div>
        <div className="mb-1 font-medium text-ink-2">היילייט</div>
        {data.highlight ? (
          <>
            <p className="text-[14px] font-semibold">{data.highlight.main}</p>
            {data.highlight.secondary.length > 0 && <p className="text-ink-2">{data.highlight.secondary.join(" · ")}</p>}
            <p className="text-[12px] text-muted">
              {data.highlight.verified ? "מבוסס בראיות" : "לאימות"}
              {data.highlight.reason ? ` · ${data.highlight.reason}` : ""}
            </p>
          </>
        ) : (
          <p className="text-muted">לא זוהה מאפיין מיוחד.</p>
        )}
      </div>
      <div>
        <div className="mb-1 flex items-center justify-between">
          <span className="font-medium text-ink-2">קטגוריות ומאפיינים</span>
          {data.canEdit && !editing && (
            <Button size="sm" variant="ghost" onClick={start}>
              עריכה
            </Button>
          )}
        </div>
        {!editing ? (
          <div className="flex flex-wrap gap-1.5" data-testid="prep-categories">
            {data.categories.primary ? <Badge tone="info">{data.categories.primary.name}</Badge> : <span className="text-muted">לא סווג</span>}
            {data.categories.secondary.map((c) => (
              <Badge key={c.id} dot={false}>
                {c.name}
              </Badge>
            ))}
            {data.categories.attributes.map((c) => (
              <Badge key={c.id} tone="accent" dot={false}>
                {c.name}
              </Badge>
            ))}
            {data.categories.primary?.source === "AI" && <span className="text-[11.5px] text-muted">הצעת AI</span>}
          </div>
        ) : (
          <div className="space-y-3">
            <label className="flex flex-wrap items-center gap-2">
              קטגוריה ראשית
              <Select value={primary} onChange={(e) => setPrimary(e.target.value)} className="w-auto">
                <option value="">ללא</option>
                {content.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </Select>
            </label>
            <fieldset>
              <legend className="text-muted">קטגוריות משניות</legend>
              <div className="flex flex-wrap gap-x-3 gap-y-1">
                {content.filter((c) => c.id !== primary).map((c) => (
                  <Checkbox key={c.id} label={c.name} checked={secondary.includes(c.id)} onChange={() => toggle(secondary, setSecondary, c.id)} />
                ))}
              </div>
            </fieldset>
            <fieldset>
              <legend className="text-muted">מאפיינים מיוחדים</legend>
              <div className="flex flex-wrap gap-x-3 gap-y-1">
                {attrs.map((c) => (
                  <Checkbox key={c.id} label={c.name} checked={attributes.includes(c.id)} onChange={() => toggle(attributes, setAttributes, c.id)} />
                ))}
              </div>
            </fieldset>
            <div className="flex gap-2">
              <Button size="sm" variant="primary" onClick={save} loading={saving}>
                שמירה
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
                ביטול
              </Button>
            </div>
          </div>
        )}
      </div>
      <TagsEditor itemId={itemId} data={data} onSaved={onSaved} />
    </div>
  );
}

/** The book's tags on the auction site: the AI's choice, or a person's. */
function TagsEditor({ itemId, data, onSaved }: { itemId: string; data: CatalogPrep; onSaved: () => void }) {
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [first, setFirst] = useState("");
  const [second, setSecond] = useState("");
  const [saving, setSaving] = useState(false);
  const name = (code: string) => data.tagOptions.flatMap((g) => g.tags).find((t) => t.code === code)?.name ?? code;
  const save = async () => {
    setSaving(true);
    try {
      await api(`/api/inventory/${itemId}/tags`, { method: "PUT", json: { tags: [first, second].filter(Boolean) } });
      toast.success("התגיות נשמרו");
      setEditing(false);
      onSaved();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };
  const pick = (label: string, value: string, set: (v: string) => void) => (
    <label className="flex flex-wrap items-center gap-2">
      {label}
      <Select value={value} onChange={(e) => set(e.target.value)} className="w-auto max-w-full">
        <option value="">ללא</option>
        {data.tagOptions.map((g) => (
          <optgroup key={g.group} label={g.group}>
            {g.tags.map((t) => (
              <option key={t.code} value={t.code}>
                {t.name}
              </option>
            ))}
          </optgroup>
        ))}
      </Select>
    </label>
  );
  return (
    <div data-testid="prep-tags">
      <div className="mb-1 flex items-center justify-between">
        <span className="font-medium text-ink-2">תגיות ביטספיריט</span>
        {data.canEdit && !editing && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setFirst(data.tags.codes[0] ?? "");
              setSecond(data.tags.codes[1] ?? "");
              setEditing(true);
            }}
          >
            עריכה
          </Button>
        )}
      </div>
      {!editing ? (
        <div className="flex flex-wrap gap-1.5">
          {data.tags.codes.map((c) => (
            <Badge key={c} dot={false}>
              {name(c)}
            </Badge>
          ))}
          {!data.tags.codes.length && <span className="text-muted">ייבחרו בניתוח ה-AI או בסנכרון הראשון</span>}
          {data.tags.codes.length > 0 && !data.tags.manual && <span className="text-[11.5px] text-muted">הצעת AI</span>}
        </div>
      ) : (
        <div className="space-y-2">
          {pick("תגית 1", first, setFirst)}
          {pick("תגית 2", second, setSecond)}
          <div className="flex gap-2">
            <Button size="sm" variant="primary" onClick={save} loading={saving}>
              שמירה
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
              ביטול
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
