"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Download, Eye, FileUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/field";
import { Panel } from "@/components/ui/misc";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";
import { formatRate, sameRate, parseRate } from "@/lib/commission";
import { fmt } from "@/i18n";
import type { DocumentRow } from "@/server/finance/documents";
import { RateField, validRate } from "./shared";

type Apply = "NEW_ONLY" | "EXISTING" | "MISSING";
interface Preview {
  counts: Record<Apply, number>;
  locked: number;
  custom: number;
}

export function AgreementPanel({ consignorId, initial, canEdit }: { consignorId: string; initial: { rate: string | null; version: number }; canEdit: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [mode, setMode] = useState<"DEFAULT" | "ITEM">(initial.rate === null ? "ITEM" : "DEFAULT");
  const [rate, setRate] = useState(initial.rate ?? "");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [apply, setApply] = useState<Apply>("NEW_ONLY");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setMode(initial.rate === null ? "ITEM" : "DEFAULT");
    setRate(initial.rate ?? "");
  }, [initial.rate, initial.version]);

  const next = mode === "ITEM" ? null : validRate(rate) ? parseRate(rate) : undefined;
  const changed = next !== undefined && !sameRate(next, initial.rate);

  async function save(chosen: Apply) {
    if (next === undefined) return;
    setBusy(true);
    try {
      const r = await api<{ applied: number }>(`/api/finance/consignors/${consignorId}/agreement`, { method: "PUT", json: { rate: next, apply: chosen, expectedVersion: initial.version } });
      toast.success(r.applied ? `ההסכם נשמר, ו-${r.applied} פריטים עודכנו` : "ההסכם נשמר. יחול על פריטים חדשים");
      setPreview(null);
      router.refresh();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function ask() {
    // without a new default there is nothing to apply to existing books
    if (next === null) {
      if (window.confirm("לבטל את עמלת ברירת המחדל? פריטים קיימים נשארים כפי שהם, ופריטים חדשים ייקלטו בלי עמלה.")) await save("NEW_ONLY");
      return;
    }
    setBusy(true);
    try {
      const r = await api<{ preview: Preview }>(`/api/finance/consignors/${consignorId}/agreement?rate=${encodeURIComponent(next!)}`);
      setApply("NEW_ONLY");
      setPreview(r.preview);
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const choice = (value: Apply, title: string, note: string) => (
    <label className="flex cursor-pointer gap-2.5 rounded-md border border-rule px-3 py-2 has-[:checked]:border-ink/50 has-[:checked]:bg-stone-2">
      <input type="radio" name="apply" className="mt-1 accent-[var(--color-ink)]" checked={apply === value} onChange={() => setApply(value)} />
      <span>
        <span className="block text-[13.5px] font-medium">{title}</span>
        <span className="block text-[12.5px] text-muted">{note}</span>
      </span>
    </label>
  );

  return (
    <Panel title="הסכם עמלות" bodyClassName="space-y-3 px-5 py-4">
      {!canEdit ? (
        <p className="text-[13.5px]">{initial.rate === null ? "עמלה לפי פריט (אין ברירת מחדל)" : <>עמלת מוכר ברירת מחדל: <b className="num">{formatRate(initial.rate)}</b></>}</p>
      ) : (
        <>
          <div className="flex flex-wrap gap-4 text-[13.5px]" role="radiogroup" aria-label="סוג ההסכם">
            {(
              [
                ["DEFAULT", "עמלת ברירת מחדל"],
                ["ITEM", "עמלה לפי פריט"],
              ] as const
            ).map(([v, label]) => (
              <label key={v} className="flex cursor-pointer items-center gap-2">
                <input type="radio" className="accent-[var(--color-ink)]" checked={mode === v} onChange={() => setMode(v)} />
                {label}
              </label>
            ))}
          </div>
          {mode === "DEFAULT" ? <RateField value={rate} onChange={setRate} label="עמלת מוכר ברירת מחדל (%)" /> : <p className="text-[12.5px] text-muted">פריטים חדשים ייקלטו כרגיל ויסומנו כ״חסרה עמלה״, עד שמנהל ישלים אותה.</p>}
          <Button variant="primary" disabled={!changed} loading={busy} onClick={() => void ask()} data-testid="agreement-save">
            שמירת ההסכם
          </Button>
        </>
      )}

      <Dialog
        open={!!preview}
        onClose={() => setPreview(null)}
        title="על אילו פריטים להחיל?"
        description={`עמלת ברירת המחדל תשתנה מ-${formatRate(initial.rate)} ל-${next ? formatRate(next) : ""}.`}
        footer={
          <>
            <Button variant="primary" loading={busy} onClick={() => void save(apply)} data-testid="agreement-confirm">
              אישור
            </Button>
            <Button onClick={() => setPreview(null)}>ביטול</Button>
          </>
        }
      >
        {preview && (
          <div className="space-y-2">
            {choice("NEW_ONLY", "פריטים חדשים בלבד", "שום פריט קיים לא משתנה.")}
            {choice("EXISTING", `גם פריטים קיימים בלי עמלה מיוחדת (${preview.counts.EXISTING})`, "פריטים שטרם נמכרו, עם ברירת המחדל הקודמת או בלי עמלה.")}
            {choice("MISSING", `חדשים, והשלמת קיימים בלי עמלה (${preview.counts.MISSING})`, "רק פריטים שאין להם עמלה כלל.")}
            <p className="text-[12.5px] text-muted">
              לא ישתנו בכל מקרה: <span className="num">{preview.locked}</span> פריטים שנמכרו או ננעלו, <span className="num">{preview.custom}</span> עם עמלה מיוחדת.
            </p>
          </div>
        )}
      </Dialog>
    </Panel>
  );
}

export function DocumentsPanel({ consignorId }: { consignorId: string }) {
  const toast = useToast();
  const [docs, setDocs] = useState<DocumentRow[] | null>(null);
  const [form, setForm] = useState<{ replaces: DocumentRow | null } | null>(null);
  const [title, setTitle] = useState("");
  const [date, setDate] = useState("");
  const [notes, setNotes] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    void api<{ documents: DocumentRow[] }>(`/api/finance/consignors/${consignorId}/documents`).then(
      (r) => setDocs(r.documents),
      (e) => toast.error(errorMessage(e)),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [consignorId]);
  useEffect(load, [load]);

  function open(replaces: DocumentRow | null) {
    setTitle(replaces?.title ?? "");
    setDate("");
    setNotes("");
    setFile(null);
    setForm({ replaces });
  }

  async function upload() {
    if (!file) return;
    setBusy(true);
    try {
      const body = new FormData();
      body.set("file", file);
      body.set("kind", "AGREEMENT");
      body.set("title", title);
      body.set("agreementDate", date);
      body.set("notes", notes);
      if (form?.replaces) body.set("replacesId", form.replaces.id);
      await api(`/api/finance/consignors/${consignorId}/documents`, { method: "POST", body });
      toast.success("המסמך נשמר");
      setForm(null);
      load();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel
      title="מסמכים והסכמים"
      actions={
        <Button size="sm" icon={<FileUp />} onClick={() => open(null)}>
          העלאת מסמך
        </Button>
      }
    >
      {docs === null ? (
        <p className="px-5 py-3 text-[13px] text-muted">טוען…</p>
      ) : docs.length === 0 ? (
        <p className="px-5 py-3 text-[13px] text-muted">לא הועלו מסמכים. אפשר להעלות חוזה חתום כקובץ PDF או תמונה.</p>
      ) : (
        <ul className="divide-y divide-rule" data-testid="documents">
          {docs.map((d) => (
            <li key={d.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-5 py-2.5 text-[13px]">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 font-medium">
                  {d.title}
                  {d.replaced && <Badge tone="neutral">גרסה קודמת</Badge>}
                </div>
                <div className="text-[12px] text-muted">
                  {d.agreementDate && <>תאריך ההסכם {fmt.date(d.agreementDate)} · </>}
                  <bdi>{d.fileName}</bdi> · הועלה {fmt.date(d.createdAt)}
                  {d.uploadedBy && ` · ${d.uploadedBy}`}
                </div>
                {d.notes && <div className="whitespace-pre-line text-[12.5px] text-ink-2">{d.notes}</div>}
              </div>
              <a className="inline-flex items-center gap-1 rounded-md px-2 py-1 hover:bg-stone" href={`/api/finance/documents/${d.id}`} target="_blank" rel="noreferrer">
                <Eye className="size-3.5" /> צפייה
              </a>
              <a className="inline-flex items-center gap-1 rounded-md px-2 py-1 hover:bg-stone" href={`/api/finance/documents/${d.id}?download=1`}>
                <Download className="size-3.5" /> הורדה
              </a>
              {!d.replaced && (
                <Button size="sm" variant="ghost" onClick={() => open(d)}>
                  גרסה חדשה
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      <Dialog
        open={!!form}
        onClose={() => setForm(null)}
        title={form?.replaces ? "גרסה חדשה להסכם" : "העלאת מסמך"}
        description={form?.replaces ? "המסמך הקודם נשמר וזמין לצפייה." : "PDF או תמונה, עד 20MB."}
        footer={
          <>
            <Button variant="primary" loading={busy} disabled={!file || !title.trim()} onClick={() => void upload()} data-testid="document-upload">
              שמירה
            </Button>
            <Button onClick={() => setForm(null)}>ביטול</Button>
          </>
        }
      >
        <div className="space-y-3">
          <Field label="כותרת המסמך" required>
            {(p) => <Input {...p} value={title} onChange={(e) => setTitle(e.target.value)} />}
          </Field>
          <Field label="תאריך ההסכם">{(p) => <Input {...p} type="date" value={date} onChange={(e) => setDate(e.target.value)} />}</Field>
          <Field label="הערות">{(p) => <Textarea {...p} value={notes} onChange={(e) => setNotes(e.target.value)} />}</Field>
          <Field label="קובץ" required>
            {(p) => <input {...p} type="file" accept="application/pdf,image/jpeg,image/png,image/webp" onChange={(e) => setFile(e.target.files?.[0] ?? null)} className="text-[13px]" />}
          </Field>
        </div>
      </Dialog>
    </Panel>
  );
}
