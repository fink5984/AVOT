"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { CircleCheck, Lock, Percent, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";
import { fmt } from "@/i18n";
import type { FinanceIssue } from "@/server/finance/lots";
import { LotTermsDialog } from "./lot-terms-dialog";

interface Status {
  issues: FinanceIssue[];
  lock: { at: string; by: string | null } | null;
  closed: boolean;
}

/** The financial readiness of a catalog, and "final publication": closing its commission terms. */
export function CatalogFinance({ catalogId, canEdit, canCorrect }: { catalogId: string; canEdit: boolean; canCorrect: boolean }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [lotId, setLotId] = useState<string | null>(null);

  const load = useCallback(() => {
    void api<Status>(`/api/finance/catalogs/${catalogId}`).then(setData, (e) => toast.error(errorMessage(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalogId]);
  useEffect(() => {
    if (open) load();
  }, [open, load]);

  async function act(method: "POST" | "DELETE", body: unknown, done: string) {
    setBusy(true);
    try {
      await api(`/api/finance/catalogs/${catalogId}`, { method, json: body });
      toast.success(done);
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(false);
      load();
    }
  }

  return (
    <>
      <Button icon={<Percent />} onClick={() => setOpen(true)} data-testid="catalog-finance">
        בדיקה כספית
      </Button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="מוכנות כספית לפרסום"
        description="לכל פריט צריך מפקיד ועמלת מוכר (גם 0% הוא ערך תקין), ולכל לוט משולב שיטת חישוב ברורה. חוסר כאן אינו עוצר צילום או עריכה."
        width="lg"
        footer={
          data && canEdit && !data.lock ? (
            <Button variant="primary" icon={<Lock />} loading={busy} disabled={data.issues.length > 0} onClick={() => window.confirm("לנעול את תנאי העמלה של הקטלוג? אחרי הנעילה שינוי עמלה דורש הרשאת תיקון וסיבה.") && void act("POST", {}, "תנאי העמלה ננעלו")} data-testid="lock-terms">
              נעילת תנאי העמלה (פרסום סופי)
            </Button>
          ) : data?.lock && canCorrect ? (
            <Button
              loading={busy}
              onClick={() => {
                const reason = window.prompt("סיבה לפתיחת הנעילה:");
                if (reason?.trim()) void act("DELETE", { reason }, "הנעילה נפתחה");
              }}
            >
              פתיחת הנעילה
            </Button>
          ) : undefined
        }
      >
        {!data ? (
          <p className="py-6 text-center text-[13px] text-muted">בודק…</p>
        ) : (
          <div className="space-y-3 text-[13px]">
            {data.lock && (
              <p className="flex items-center gap-2 rounded-md bg-stone px-3 py-2">
                <Lock className="size-4" /> תנאי העמלה ננעלו {fmt.dateTime(data.lock.at)}
                {data.lock.by && ` על ידי ${data.lock.by}`}
              </p>
            )}
            {data.issues.length === 0 ? (
              <p className="flex items-center gap-2 rounded-md bg-green-soft px-3 py-2 text-green-2" data-testid="finance-ready">
                <CircleCheck className="size-4" /> כל הפריטים בקטלוג מוגדרים מבחינה כספית
              </p>
            ) : (
              <>
                <p className="flex items-center gap-2 text-danger">
                  <TriangleAlert className="size-4" />
                  <span>
                    <span className="num">{new Set(data.issues.map((i) => i.lotId)).size}</span> פריטים אינם מוכנים
                  </span>
                </p>
                <ul className="max-h-80 divide-y divide-rule overflow-y-auto rounded-md border border-rule" data-testid="finance-issues">
                  {data.issues.map((i, n) => (
                    <li key={n} className="flex flex-wrap items-center gap-2 px-3 py-1.5">
                      <span className="num w-10 text-muted">{i.lotNumber}</span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">{i.title}</span>
                        <span className="block text-muted">{i.message}</span>
                      </span>
                      {i.combined && (
                        <Button size="sm" onClick={() => setLotId(i.lotId)}>
                          תנאי הלוט
                        </Button>
                      )}
                      <Link href={i.href} className="font-medium text-accent-2 hover:underline">
                        לתיקון
                      </Link>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        )}
      </Dialog>
      <LotTermsDialog lotId={lotId} canEdit={canEdit} canCorrect={canCorrect} onClose={() => setLotId(null)} onSaved={load} />
    </>
  );
}
