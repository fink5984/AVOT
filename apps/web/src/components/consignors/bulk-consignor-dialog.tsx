"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";
import type { BulkConsignorPreview, BulkConsignorResult } from "@/server/services/bulk-consignor";
import { ConsignorSelect } from "./consignor-select";
import type { ConsignorLite } from "./consignor-dialog";

const SHOWN = 8;

/**
 * Gives the chosen books to one consignor. Before anything changes it says which of them already belong to somebody
 * else (by whom, with the books listed), and which cannot move; the person confirms with that in front of them.
 */
export function BulkConsignorDialog({ itemIds, onClose, onDone }: { itemIds: string[] | null; onClose: () => void; onDone?: () => void }) {
  const router = useRouter();
  const toast = useToast();
  const [consignor, setConsignor] = useState<ConsignorLite | null>(null);
  const [preview, setPreview] = useState<BulkConsignorPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setConsignor(null);
    setPreview(null);
    setError(null);
    setBusy(false);
  }, [itemIds]);

  // every choice of consignor asks again who owns what; an answer to an earlier choice is dropped
  useEffect(() => {
    if (!itemIds || !consignor) {
      setPreview(null);
      return;
    }
    let current = true;
    setLoading(true);
    setError(null);
    api<BulkConsignorPreview>("/api/inventory/bulk-consignor", { method: "POST", json: { itemIds, consignorId: consignor.id, preview: true } })
      .then((p) => current && setPreview(p))
      .catch((err) => current && (setPreview(null), setError(errorMessage(err))))
      .finally(() => current && setLoading(false));
    return () => {
      current = false;
    };
  }, [itemIds, consignor]);

  const others = preview?.fromOthers.reduce((n, g) => n + g.books.length, 0) ?? 0;
  const willChange = preview ? others + preview.unassigned.length : 0;

  async function apply() {
    if (!itemIds || !consignor || busy || !willChange) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<BulkConsignorResult>("/api/inventory/bulk-consignor", { method: "POST", json: { itemIds, consignorId: consignor.id } });
      if (r.failed.length) {
        toast.error(`${r.changed} ספרים שויכו ל${consignor.name}; ${r.failed.length} לא שויכו`, { detail: r.failed.slice(0, 4).map((f) => `${f.inventoryNumber}: ${f.message}`).join("\n") });
      } else {
        toast.success(`${r.changed} ספרים שויכו ל${consignor.name}`);
      }
      router.refresh();
      onDone?.();
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={!!itemIds}
      onClose={() => !busy && onClose()}
      title="שיוך למפקיד"
      description={itemIds ? `${itemIds.length} ספרים נבחרו. הספרים יעברו למפקיד שתבחרו.` : undefined}
      width="md"
      footer={
        <>
          <Button variant="primary" loading={busy} disabled={!preview || !willChange || loading} onClick={() => void apply()} data-testid="bulk-consignor-confirm">
            {!preview ? "שיוך" : willChange === 0 ? "אין מה לשנות" : others ? `אישור: להעביר ${others} ספרים ממפקידים אחרים` : `שיוך ${willChange} ספרים`}
          </Button>
          <Button onClick={onClose} disabled={busy}>
            ביטול
          </Button>
        </>
      }
    >
      <div className="space-y-3.5" data-testid="bulk-consignor">
        <Field label="מפקיד" required>
          {(p) => <ConsignorSelect id={p.id} value={consignor} onChange={(c) => setConsignor(c)} autoFocus />}
        </Field>
        {loading && <p className="text-[13px] text-muted">בודק למי הספרים משויכים עכשיו…</p>}
        {preview && (
          <div className="space-y-3 text-[13px]" data-testid="bulk-consignor-preview">
            {preview.same > 0 && (
              <p className="text-muted">
                <span className="num font-semibold">{preview.same}</span> מהספרים כבר שייכים ל{preview.target.name}.
              </p>
            )}
            {preview.unassigned.length > 0 && (
              <Group title={`${preview.unassigned.length} ספרים בלי מפקיד יקבלו את ${preview.target.name}`} books={preview.unassigned} />
            )}
            {preview.fromOthers.length > 0 && (
              <div className="space-y-2 rounded-md border border-warn/40 bg-warn-soft px-3 py-2.5" data-testid="bulk-consignor-others">
                <p className="flex items-center gap-1.5 font-semibold text-warn">
                  <AlertTriangle className="size-4 shrink-0" aria-hidden />
                  {others} ספרים כבר משויכים למפקידים אחרים ויעברו ל{preview.target.name}
                </p>
                {preview.fromOthers.map((g) => (
                  <Group key={g.consignorId ?? "none"} title={`שייכים כעת ל${g.name}: ${g.books.length}`} books={g.books} />
                ))}
              </div>
            )}
            {preview.blocked.length > 0 && (
              <div className="space-y-1 rounded-md bg-danger-soft px-3 py-2.5 text-danger" data-testid="bulk-consignor-blocked">
                <p className="font-semibold">{preview.blocked.length} ספרים לא יעברו:</p>
                {preview.blocked.map((b) => (
                  <p key={b.id}>
                    <span className="num font-mono">{b.inventoryNumber}</span> · {b.title}: {b.reason}
                  </p>
                ))}
              </div>
            )}
          </div>
        )}
        {error && (
          <p className="rounded-md bg-danger-soft px-3 py-2 text-[13px] text-danger" role="alert">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}

function Group({ title, books }: { title: string; books: { id: string; inventoryNumber: string; title: string }[] }) {
  return (
    <div>
      <p className="font-medium">{title}</p>
      <ul className="mt-1 space-y-0.5 text-ink-2">
        {books.slice(0, SHOWN).map((b) => (
          <li key={b.id} className="truncate">
            <span className="num font-mono text-[12px]">{b.inventoryNumber}</span> · {b.title}
          </li>
        ))}
        {books.length > SHOWN && <li className="text-muted">ועוד {books.length - SHOWN}…</li>}
      </ul>
    </div>
  );
}
