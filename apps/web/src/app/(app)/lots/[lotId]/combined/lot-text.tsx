"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Check, RotateCcw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, Input, Textarea } from "@/components/ui/field";
import { Panel } from "@/components/ui/misc";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";

/**
 * "פרטי הלוט": the catalog title and description of a combined lot (as a book has), edited in place, and their approval. The text lives on
 * the LOT only - it is never copied into the books. Any saved change ends an earlier approval.
 */
export function LotTextPanel({
  lotId,
  title,
  description,
  canEdit,
  lockNote,
  canApprove,
  approved,
  approvedNote,
  hash,
  block,
}: {
  lotId: string;
  title: string;
  description: string | null;
  canEdit: boolean;
  /** "ניהול עצמאי": the consignor manages the text, this person only reads it (the sentence to show) */
  lockNote: string | null;
  canApprove: boolean;
  approved: boolean;
  /** who approved and when */
  approvedNote: string | null;
  /** of the saved text and books: what an approval approves */
  hash: string;
  /** why the lot cannot be approved now */
  block: string | null;
}) {
  const router = useRouter();
  const toast = useToast();
  const saved = { title, description: description ?? "" };
  const [v, setV] = useState(saved);
  const [busy, setBusy] = useState<"save" | "approve" | null>(null);
  // the page reads the server again by itself: what is typed stays, unless the saved text really changed (an AI text applied)
  const seen = useRef(JSON.stringify(saved));
  useEffect(() => {
    const next = JSON.stringify(saved);
    if (next === seen.current) return;
    seen.current = next;
    setV(saved);
  });
  const dirty = JSON.stringify(v) !== JSON.stringify(saved);

  async function run(kind: "save" | "approve", fn: () => Promise<unknown>, done: string) {
    setBusy(kind);
    try {
      await fn();
      toast.success(done);
      router.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }
  const save = () =>
    run("save", () => api(`/api/lots/${lotId}`, { method: "PATCH", json: { title: v.title.trim(), shortDescription: null, description: v.description.trim() || null } }), "פרטי הלוט נשמרו");
  const approve = (yes: boolean) => run("approve", () => api(`/api/lots/${lotId}/approval`, { method: "POST", json: { approve: yes, hash } }), yes ? "פרטי הלוט אושרו" : "האישור בוטל");

  return (
    <Panel title="פרטי הלוט" actions={<Badge tone={approved ? "green" : "warn"}>{approved ? "אושר" : "ממתין לאישור"}</Badge>}>
      <div className="space-y-4 p-4" data-testid="lot-text" data-approved={approved ? "1" : "0"}>
        {lockNote && (
          <p className="rounded-md bg-stone-2 px-3 py-2 text-[12.5px] text-ink-2" role="note" data-testid="lot-text-lock">
            {lockNote}
          </p>
        )}
        <Field label="כותרת קטלוגית">{(p) => <Input {...p} value={v.title} readOnly={!canEdit} maxLength={300} onChange={(e) => setV({ ...v, title: e.target.value })} />}</Field>
        <Field label="תיאור קטלוגי">{(p) => <Textarea {...p} value={v.description} readOnly={!canEdit} rows={12} maxLength={20000} className="leading-relaxed" onChange={(e) => setV({ ...v, description: e.target.value })} />}</Field>
        {dirty && (
          <div className="flex gap-2">
            <Button variant="primary" loading={busy === "save"} disabled={!v.title.trim()} onClick={save}>
              שמירה
            </Button>
            <Button variant="ghost" onClick={() => setV(saved)}>
              ביטול
            </Button>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3 border-t border-rule pt-4 text-[13px]">
          {approved ? (
            <>
              <span className="text-muted">{approvedNote}</span>
              {canApprove && (
                <Button size="sm" variant="ghost" icon={<RotateCcw />} loading={busy === "approve"} onClick={() => approve(false)}>
                  ביטול האישור
                </Button>
              )}
            </>
          ) : canApprove ? (
            <>
              <Button variant="primary" icon={<Check />} loading={busy === "approve"} disabled={!!block || dirty} onClick={() => approve(true)}>
                אישור פרטי הלוט
              </Button>
              {(dirty || block) && <span className="text-warn">{dirty ? "יש לשמור את השינויים לפני האישור" : block}</span>}
            </>
          ) : (
            <span className="text-muted">{block ?? "ממתין לאישור של מי שמוסמך לאשר."}</span>
          )}
        </div>
      </div>
    </Panel>
  );
}
