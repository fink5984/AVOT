"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Calculator, CircleCheck, Download, Eye, Plus, Receipt } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge, type Tone } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Select, Textarea } from "@/components/ui/field";
import { EmptyState, Panel } from "@/components/ui/misc";
import { useToast } from "@/components/ui/toast";
import { ApiError, api, errorMessage } from "@/lib/api";
import { formatRate } from "@/lib/commission";
import { fmt } from "@/i18n";
import { cn } from "@/lib/cn";
import type { SettlementDetail, SettlementSummary } from "@/server/finance/settlements";
import { Money, newOpId } from "./shared";
import { HistoryList } from "./history-list";
import { LotTermsDialog } from "./lot-terms-dialog";

export interface SettlementPerms {
  approve: boolean;
  pay: boolean;
  report: boolean;
  correct: boolean;
  /** may set the terms of a combined lot */
  commission: boolean;
}
interface Totals {
  currency: string;
  hammer: string;
  commission: string;
  owed: string;
  paid: string;
  balance: string;
  drafts: number;
}

const STATUS: Record<SettlementSummary["status"], [string, Tone]> = { DRAFT: ["טיוטה", "warn"], APPROVED: ["מאושרת", "green"], CANCELLED: ["מבוטלת", "neutral"] };
const PAYMENT: Record<SettlementSummary["payment"], [string, Tone]> = { UNPAID: ["טרם שולם", "warn"], PARTIAL: ["שולם חלקית", "info"], PAID: ["שולם במלואו", "green"] };
const Status = ({ s }: { s: SettlementSummary }) => (
  <span className="flex flex-wrap gap-1">
    <Badge tone={STATUS[s.status][1]}>{STATUS[s.status][0]}</Badge>
    {s.status === "APPROVED" && <Badge tone={PAYMENT[s.payment][1]}>{PAYMENT[s.payment][0]}</Badge>}
  </span>
);

/** The one settlements screen: the consignors page shows everybody's, a consignor's card only theirs. */
export function SettlementsView({ settlements, totals, awaiting, perms, showConsignor, consignorId }: { settlements: SettlementSummary[]; totals: Totals[]; awaiting: { id: string; label: string; open: number }[]; perms: SettlementPerms; showConsignor: boolean; consignorId?: string }) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = useState<string | null>(null);
  const [catalog, setCatalog] = useState("");
  const [busy, setBusy] = useState(false);

  async function generate() {
    setBusy(true);
    try {
      const r = await api<{ ids: string[] }>("/api/finance/settlements", { method: "POST", json: { catalogId: catalog, consignorId: consignorId ?? null } });
      toast.success(r.ids.length ? `חושבו ${r.ids.length} טיוטות התחשבנות` : "אין מכירות להתחשבנות בקטלוג הזה");
      setCatalog("");
      router.refresh();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const stats: [string, keyof Totals][] = [
    ["סך מחירי הפטיש", "hammer"],
    ["עמלות מוכר לבית המכירות", "commission"],
    ["מגיע למפקידים", "owed"],
    ["שולם", "paid"],
    ["יתרה לתשלום (מאושרות)", "balance"],
  ];

  return (
    <div className="space-y-3">
      {(totals.length ? totals : [{ currency: "USD", hammer: "0.00", commission: "0.00", owed: "0.00", paid: "0.00", balance: "0.00", drafts: 0 }]).map((tt) => (
        <div key={tt.currency} className="card grid grid-cols-2 divide-rule sm:grid-cols-5 sm:divide-x sm:divide-x-reverse" data-testid="settlement-totals">
          {stats.map(([label, k]) => (
            <div key={k} className="px-4 py-3">
              <div className="text-[12px] text-muted">
                {label} <span className="text-faint">({tt.currency})</span>
              </div>
              <div className="num mt-0.5 text-[19px] font-semibold">
                <Money v={tt[k] as string} />
              </div>
            </div>
          ))}
          {tt.drafts > 0 && <div className="col-span-full border-t border-rule px-4 py-1.5 text-[12px] text-muted">כולל {tt.drafts} טיוטות שטרם אושרו (אינן חוב לתשלום).</div>}
        </div>
      ))}

      {perms.approve && awaiting.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-warn/40 bg-warn-soft px-3 py-2 text-[13px]" data-testid="awaiting">
          <Calculator className="size-4 text-warn" />
          <span>יש מכירות שהסתיימו וטרם חושבה להן התחשבנות:</span>
          <Select value={catalog} onChange={(e) => setCatalog(e.target.value)} className="h-8 w-auto max-w-full" aria-label="מכירה לחישוב">
            <option value="">בחירת מכירה…</option>
            {awaiting.map((a) => (
              <option key={a.id} value={a.id}>
                {a.label} ({a.open} לוטים)
              </option>
            ))}
          </Select>
          <Button size="sm" variant="primary" disabled={!catalog} loading={busy} onClick={() => void generate()} data-testid="generate">
            חישוב טיוטה
          </Button>
        </div>
      )}

      <div className="card overflow-hidden">
        {settlements.length === 0 ? (
          <EmptyState icon={<Receipt />} title="אין התחשבנויות">
            התחשבנות נוצרת אחרי ״סיום מכירה״ של קטלוג, לפי מחירי הפטיש שנרשמו.
          </EmptyState>
        ) : (
          <ul className="divide-y divide-rule" data-testid="settlements">
            {settlements.map((s) => (
              <li key={s.id}>
                <button type="button" onClick={() => setOpen(s.id)} className="grid w-full grid-cols-2 items-center gap-x-3 gap-y-1 px-4 py-2.5 text-start text-[13px] hover:bg-stone-2 lg:grid-cols-[minmax(0,1.6fr)_repeat(5,minmax(0,1fr))_auto]" data-testid="settlement-row">
                  <span className="col-span-2 min-w-0 lg:col-span-1">
                    <span className="block truncate font-medium">
                      {showConsignor ? s.consignorName : `קטלוג ${s.catalogNumber}`}
                      {s.number > 1 && <span className="text-muted"> · משלימה {s.number}</span>}
                    </span>
                    <span className="block truncate text-[12px] text-muted">
                      {s.houseName} · קטלוג <span className="num">{s.catalogNumber}</span> · {s.saleDate ? fmt.date(s.saleDate) : "ללא תאריך"} · <span className="num">{s.soldItems}</span> נמכרו
                    </span>
                  </span>
                  {(
                    [
                      ["פטיש", s.hammerTotal],
                      ["עמלות", s.commissionTotal],
                      ["למפקיד", s.owed],
                      ["שולם", s.paid],
                      ["יתרה", s.balance],
                    ] as const
                  ).map(([label, v]) => (
                    <span key={label}>
                      <span className="block text-[11.5px] text-muted">{label}</span>
                      <span className={cn("block", label === "יתרה" && "font-semibold")}>
                        <Money v={v} />
                      </span>
                    </span>
                  ))}
                  <Status s={s} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <SettlementDialog id={open} perms={perms} onClose={() => setOpen(null)} onChanged={() => router.refresh()} />
    </div>
  );
}

type Sub = "pay" | "adjust" | "cancel" | { void: string } | null;

function SettlementDialog({ id, perms, onClose, onChanged }: { id: string | null; perms: SettlementPerms; onClose: () => void; onChanged: () => void }) {
  const toast = useToast();
  const [data, setData] = useState<SettlementDetail | null>(null);
  const [sub, setSub] = useState<Sub>(null);
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState(false);
  const [round, setRound] = useState(0);
  const [lotId, setLotId] = useState<string | null>(null);

  const load = useCallback(() => {
    if (!id) return;
    void api<SettlementDetail>(`/api/finance/settlements/${id}`).then(setData, (e) => {
      toast.error(errorMessage(e));
      onClose();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  useEffect(() => {
    setData(null);
    setSub(null);
    setHistory(false);
    load();
  }, [load]);
  const changed = () => {
    setSub(null);
    setRound((n) => n + 1);
    load();
    onChanged();
  };

  async function act(fn: () => Promise<unknown>, done: string) {
    setBusy(true);
    try {
      await fn();
      toast.success(done);
      changed();
    } catch (e) {
      toast.error(errorMessage(e));
      load();
    } finally {
      setBusy(false);
    }
  }

  const sold = data?.lines.filter((l) => l.sold) ?? [];
  const unsold = data?.lines.filter((l) => !l.sold) ?? [];
  const thumb = (assetId: string | null) => <span className="block size-10 shrink-0 overflow-hidden rounded bg-stone ring-1 ring-rule">{assetId && <img src={`/api/assets/${assetId}/thumb`} alt="" loading="lazy" className="size-full object-cover" />}</span>;

  return (
    <Dialog open={!!id} onClose={onClose} title={data ? `התחשבנות · ${data.consignorName}` : "התחשבנות"} description={data ? `${data.houseName} · קטלוג ${data.catalogNumber} · ${data.catalogName} · ${data.saleDate ? fmt.date(data.saleDate) : "ללא תאריך"}` : undefined} width="xl" className="max-w-6xl">
      {!data ? (
        <p className="py-8 text-center text-[13px] text-muted" role="status">
          טוען…
        </p>
      ) : (
        <div className="space-y-4" data-testid="settlement-detail">
          <div className="flex flex-wrap items-center gap-2">
            <Status s={data} />
            {data.approvedBy && <span className="text-[12px] text-muted">אושרה על ידי {data.approvedBy}</span>}
            <span className="flex-1" />
            {perms.report && (
              <>
                <a className="inline-flex h-8 items-center gap-1.5 rounded-md border border-rule-strong px-3 text-[13px] hover:bg-stone" href={`/api/finance/settlements/${data.id}/report?format=html`} target="_blank" rel="noreferrer">
                  <Eye className="size-3.5" /> תצוגה מקדימה
                </a>
                <a className="inline-flex h-8 items-center gap-1.5 rounded-md border border-rule-strong px-3 text-[13px] hover:bg-stone" href={`/api/finance/settlements/${data.id}/report?download=1`} data-testid="report-pdf">
                  <Download className="size-3.5" /> הורדת PDF
                </a>
              </>
            )}
            {perms.approve && data.status === "DRAFT" && (
              <>
                <Button size="sm" icon={<Calculator />} loading={busy} onClick={() => void act(() => api("/api/finance/settlements", { method: "POST", json: { catalogId: data.catalogId, consignorId: data.consignorId } }), "הטיוטה חושבה מחדש")}>
                  חישוב מחדש
                </Button>
                <Button size="sm" variant="primary" icon={<CircleCheck />} loading={busy} disabled={data.unresolved > 0} onClick={() => window.confirm("לאשר את ההתחשבנות? אחרי האישור הנתונים נעולים, ותיקון נעשה רק בהתאמה מתועדת.") && void act(() => api(`/api/finance/settlements/${data.id}/approve`, { method: "POST", json: { version: data.version } }), "ההתחשבנות אושרה")} data-testid="approve">
                  אישור
                </Button>
              </>
            )}
            {perms.approve && data.status !== "CANCELLED" && (
              <Button size="sm" variant="danger" onClick={() => setSub("cancel")}>
                ביטול
              </Button>
            )}
          </div>

          {data.status === "CANCELLED" && <p className="rounded-md bg-stone px-3 py-2 text-[13px]">בוטלה: {data.cancelReason}</p>}
          {data.unresolved > 0 && (
            <p className="rounded-md bg-danger-soft px-3 py-2 text-[13px] text-danger">
              ל-{data.unresolved} שורות אין עמלת מוכר (או שיטת חישוב ללוט משולב). השלימו ב
              <Link href={`/consignors/${data.consignorId}?ckind=missing`} className="underline">
                פריטי המפקיד
              </Link>{" "}
              וחשבו מחדש.
            </p>
          )}
          {data.warnings.map((w) => (
            <p key={w} className="rounded-md bg-warn-soft px-3 py-2 text-[13px] text-warn">
              {w}. {perms.correct && "אפשר לתקן בהתאמה כספית."}
            </p>
          ))}

          <div className="overflow-x-auto rounded-md border border-rule">
            <table className="w-full min-w-[760px] text-[13px]">
              <thead>
                <tr className="border-b border-rule bg-stone-2 text-[12px] text-muted">
                  <th className="px-2 py-2 text-start font-medium" colSpan={2}>
                    פריט
                  </th>
                  <th className="px-2 py-2 text-start font-medium">לוט</th>
                  <th className="px-2 py-2 text-start font-medium">מחיר פתיחה (מידע)</th>
                  <th className="px-2 py-2 text-start font-medium">מחיר פטיש</th>
                  <th className="px-2 py-2 text-start font-medium">עמלת מוכר</th>
                  <th className="px-2 py-2 text-start font-medium">לבית המכירות</th>
                  <th className="px-2 py-2 text-start font-medium">למפקיד</th>
                  <th className="px-2 py-2 text-start font-medium">גבייה מהקונה</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-rule">
                {sold.map((l) => (
                  <tr key={l.id} data-testid="settlement-line">
                    <td className="px-2 py-1.5">{thumb(l.thumbAssetId)}</td>
                    <td className="px-2 py-1.5">
                      <div className="font-medium">{l.title}</div>
                      <div className="num font-mono text-[11.5px] text-muted">{l.inventoryNumber}</div>
                      {l.books.length > 1 && (
                        <ul className="mt-1 space-y-0.5 text-[11.5px] text-muted">
                          {l.books.map((b) => (
                            <li key={b.itemId}>
                              <Link href={`/inventory/${b.itemId}`} className="hover:underline">
                                <span className="num font-mono">{b.inventoryNumber}</span> {b.title}
                              </Link>{" "}
                              ({formatRate(b.rate)})
                            </li>
                          ))}
                        </ul>
                      )}
                      {perms.commission && data.status === "DRAFT" && (l.books.length > 1 || l.sharePct) && (
                        <button type="button" className="text-[11.5px] font-medium text-accent-2 hover:underline" onClick={() => setLotId(l.lotId)}>
                          תנאי הלוט
                        </button>
                      )}
                      {l.sharePct && <div className="text-[11.5px] text-info">חלק מלוט משולב: {l.sharePct}% מהמחיר</div>}
                    </td>
                    <td className="num px-2 py-1.5">{l.lotNumber}</td>
                    <td className="px-2 py-1.5 text-muted">
                      <Money v={l.startingPrice} />
                    </td>
                    <td className="px-2 py-1.5">
                      <Money v={l.hammerPrice} />
                    </td>
                    <td className="num px-2 py-1.5">
                      {formatRate(l.rate, "חסרה")}
                      {l.rateSource === "CUSTOM" && <div className="text-[11px] text-accent-2">מיוחדת</div>}
                      {l.rateSource === "LOT" && <div className="text-[11px] text-info">מוסכמת ללוט</div>}
                    </td>
                    <td className="px-2 py-1.5">
                      <Money v={l.commissionAmount} />
                    </td>
                    <td className="px-2 py-1.5 font-semibold">
                      <Money v={l.netAmount} />
                    </td>
                    <td className="px-2 py-1.5">{l.collected ? <Badge tone="green">נגבה</Badge> : <Badge tone="neutral">טרם אומתה</Badge>}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot className="border-t-2 border-rule-strong bg-stone-2 font-semibold">
                <tr>
                  <td colSpan={4} className="px-2 py-2">
                    סה״כ ({data.currency})
                  </td>
                  <td className="px-2 py-2">
                    <Money v={data.hammerTotal} />
                  </td>
                  <td />
                  <td className="px-2 py-2">
                    <Money v={data.commissionTotal} />
                  </td>
                  <td className="px-2 py-2">
                    <Money v={data.netTotal} />
                  </td>
                  <td />
                </tr>
              </tfoot>
            </table>
          </div>

          {unsold.length > 0 && (
            <Panel title={`לא נמכרו (${unsold.length})`}>
              <ul className="divide-y divide-rule text-[13px]">
                {unsold.map((l) => (
                  <li key={l.id} className="flex items-center gap-3 px-4 py-1.5">
                    {thumb(l.thumbAssetId)}
                    <span className="num w-10 text-muted">{l.lotNumber}</span>
                    <span className="num font-mono text-[12px]">{l.inventoryNumber}</span>
                    <span className="truncate">{l.title}</span>
                  </li>
                ))}
              </ul>
            </Panel>
          )}

          <div className="grid gap-4 lg:grid-cols-2">
            <Panel title="סיכום" bodyClassName="px-4 py-2">
              <dl className="text-[13px]">
                {(
                  [
                    ["נטו לפי תוצאות המכירה", data.netTotal],
                    ["התאמות מאושרות", data.adjustments],
                    ["סך המגיע למפקיד", data.owed],
                    ["מתוכו נגבה מהקונים", data.collectedNet],
                    ["שולם למפקיד", data.paid],
                    ["יתרה לתשלום", data.balance],
                  ] as const
                ).map(([label, v]) => (
                  <div key={label} className={cn("flex justify-between border-b border-rule/60 py-1", label === "יתרה לתשלום" && "border-0 text-[15px] font-semibold")}>
                    <dt>{label}</dt>
                    <dd>
                      <Money v={v} />
                    </dd>
                  </div>
                ))}
                <div className="flex justify-between py-1 text-[12px] text-muted">
                  <dt>עמלת קונה (נפרדת, לא מנוכה מהמפקיד)</dt>
                  <dd>
                    <Money v={data.buyerPremiumTotal} fallback="לא ידועה" />
                  </dd>
                </div>
              </dl>
              {data.adjustmentRows.map((a) => (
                <p key={a.id} className="text-[12px] text-muted">
                  התאמה <Money v={a.amount} />: {a.reason} ({a.by}, {fmt.date(a.at)})
                </p>
              ))}
              {perms.correct && data.status === "APPROVED" && (
                <Button size="sm" variant="ghost" className="mt-1" onClick={() => setSub("adjust")}>
                  התאמה כספית
                </Button>
              )}
            </Panel>
            <Panel
              title="תשלומים למפקיד"
              actions={
                perms.pay && data.status === "APPROVED" ? (
                  <Button size="sm" icon={<Plus />} onClick={() => setSub("pay")} data-testid="add-payment">
                    רישום תשלום
                  </Button>
                ) : undefined
              }
            >
              {data.payments.length === 0 ? (
                <p className="px-4 py-3 text-[13px] text-muted">{data.status === "APPROVED" ? "לא נרשמו תשלומים" : "תשלומים נרשמים אחרי אישור ההתחשבנות"}</p>
              ) : (
                <ul className="divide-y divide-rule text-[13px]" data-testid="payments">
                  {data.payments.map((p) => (
                    <li key={p.id} className={cn("px-4 py-2", p.status === "VOIDED" && "text-muted")}>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className={cn("font-semibold", p.status === "VOIDED" && "line-through")}>
                          <Money v={p.amount} />
                        </span>
                        <span className="num">{fmt.date(p.paidAt)}</span>
                        {p.method && <span>{p.method}</span>}
                        {p.reference && <span>אסמכתה {p.reference}</span>}
                        {p.documentId && (
                          <a className="underline" href={`/api/finance/documents/${p.documentId}`} target="_blank" rel="noreferrer">
                            מסמך
                          </a>
                        )}
                        <span className="flex-1" />
                        {p.status === "VOIDED" ? (
                          <Badge tone="neutral">בוטל</Badge>
                        ) : (
                          perms.pay && (
                            <Button size="sm" variant="ghost" onClick={() => setSub({ void: p.id })}>
                              ביטול תשלום
                            </Button>
                          )
                        )}
                      </div>
                      <div className="text-[12px] text-muted">
                        נרשם על ידי {p.by} · {fmt.dateTime(p.at)}
                        {p.notes && ` · ${p.notes}`}
                        {p.overReason && ` · חריגה מהיתרה: ${p.overReason}`}
                        {p.status === "VOIDED" && ` · בוטל על ידי ${p.voidedBy}: ${p.voidReason}`}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>
          </div>

          <div>
            <button type="button" className="text-[13px] font-medium text-ink-2 underline-offset-2 hover:underline" onClick={() => setHistory((h) => !h)}>
              {history ? "הסתרת ההיסטוריה" : "היסטוריית ההתחשבנות"}
            </button>
            {history && (
              <div className="mt-2 rounded-md border border-rule">
                <HistoryList settlementId={data.id} refresh={round} />
              </div>
            )}
          </div>

          <LotTermsDialog lotId={lotId} canEdit={perms.commission} canCorrect={perms.correct} onClose={() => setLotId(null)} onSaved={() => toast.success("לחצו ״חישוב מחדש״ כדי לעדכן את הטיוטה")} />
          {sub === "pay" && <PaymentForm data={data} onClose={() => setSub(null)} onDone={changed} />}
          {sub === "adjust" && <AdjustForm id={data.id} onClose={() => setSub(null)} onDone={changed} />}
          {sub === "cancel" && <ReasonForm title="ביטול ההתחשבנות" text="ההתחשבנות נשמרת כמבוטלת, ואפשר לחשב חדשה." onClose={() => setSub(null)} onConfirm={(reason) => act(() => api(`/api/finance/settlements/${data.id}/cancel`, { method: "POST", json: { reason } }), "ההתחשבנות בוטלה")} />}
          {typeof sub === "object" && sub && <ReasonForm title="ביטול תשלום" text="התשלום נשאר בהיסטוריה כמבוטל." onClose={() => setSub(null)} onConfirm={(reason) => act(() => api(`/api/finance/payments/${sub.void}/void`, { method: "POST", json: { reason } }), "התשלום בוטל")} />}
        </div>
      )}
    </Dialog>
  );
}

function ReasonForm({ title, text, onClose, onConfirm }: { title: string; text: string; onClose: () => void; onConfirm: (reason: string) => void }) {
  const [reason, setReason] = useState("");
  return (
    <Dialog
      open
      onClose={onClose}
      title={title}
      description={text}
      footer={
        <>
          <Button variant="danger" disabled={reason.trim().length < 2} onClick={() => onConfirm(reason.trim())}>
            אישור
          </Button>
          <Button onClick={onClose}>חזרה</Button>
        </>
      }
    >
      <Field label="סיבה" required>
        {(p) => <Textarea {...p} value={reason} onChange={(e) => setReason(e.target.value)} autoFocus />}
      </Field>
    </Dialog>
  );
}

function AdjustForm({ id, onClose, onDone }: { id: string; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [opId] = useState(newOpId);
  async function save() {
    setBusy(true);
    try {
      await api(`/api/finance/settlements/${id}/adjustments`, { method: "POST", json: { amount, reason, opId } });
      toast.success("ההתאמה נרשמה");
      onDone();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onClose={onClose}
      title="התאמה כספית"
      description="ההתחשבנות המקורית אינה משתנה. ההתאמה נוספת לה, עם סיבה."
      footer={
        <>
          <Button variant="primary" loading={busy} disabled={!amount.trim() || reason.trim().length < 2} onClick={() => void save()}>
            רישום
          </Button>
          <Button onClick={onClose}>ביטול</Button>
        </>
      }
    >
      <div className="space-y-3">
        <Field label="סכום (סכום שלילי מפחית מהמגיע למפקיד)" required>
          {(p) => <Input {...p} dir="ltr" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />}
        </Field>
        <Field label="סיבה" required>
          {(p) => <Textarea {...p} value={reason} onChange={(e) => setReason(e.target.value)} />}
        </Field>
      </div>
    </Dialog>
  );
}

function PaymentForm({ data, onClose, onDone }: { data: SettlementDetail; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [f, setF] = useState({ amount: Number(data.balance) > 0 ? data.balance : "", paidAt: new Date().toISOString().slice(0, 10), method: "העברה בנקאית", reference: "", notes: "", overReason: "" });
  const [file, setFile] = useState<File | null>(null);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [opId] = useState(newOpId);
  const [documentId, setDocumentId] = useState<string | null>(null);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setF((x) => ({ ...x, [k]: e.target.value }));

  async function save(confirmDuplicate = false) {
    setBusy(true);
    try {
      let doc = documentId;
      if (file && !doc) {
        const body = new FormData();
        body.set("file", file);
        body.set("kind", "PAYMENT");
        body.set("title", `אסמכתה לתשלום ${f.paidAt}`);
        doc = (await api<{ id: string }>(`/api/finance/consignors/${data.consignorId}/documents`, { method: "POST", body })).id;
        setDocumentId(doc);
      }
      await api(`/api/finance/settlements/${data.id}/payments`, { method: "POST", json: { ...f, opId, currency: data.currency, documentId: doc, overReason: f.overReason || null, confirmDuplicate } });
      toast.success("התשלום נרשם");
      onDone();
    } catch (e) {
      const code = e instanceof ApiError ? (e.details as { code?: string } | undefined)?.code : undefined;
      if (code === "DUPLICATE_PAYMENT") {
        if (window.confirm(errorMessage(e))) await save(true);
      } else {
        if (code === "OVER_BALANCE") setOver(true);
        toast.error(errorMessage(e));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title="רישום תשלום למפקיד"
      description="תיעוד של תשלום שבוצע בפועל. המערכת אינה מעבירה כסף."
      footer={
        <>
          <Button variant="primary" loading={busy} disabled={!f.amount.trim() || !f.paidAt} onClick={() => void save()} data-testid="payment-save">
            רישום
          </Button>
          <Button onClick={onClose}>ביטול</Button>
        </>
      }
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={`סכום (${data.currency})`} hint={<>יתרה: <Money v={data.balance} /></>} required>
          {(p) => <Input {...p} dir="ltr" inputMode="decimal" value={f.amount} onChange={set("amount")} />}
        </Field>
        <Field label="תאריך" required>
          {(p) => <Input {...p} type="date" value={f.paidAt} onChange={set("paidAt")} />}
        </Field>
        <Field label="אמצעי תשלום">
          {(p) => (
            <Select {...p} value={f.method} onChange={set("method")}>
              {["העברה בנקאית", "המחאה", "מזומן", "כרטיס אשראי", "קיזוז", "אחר"].map((m) => (
                <option key={m}>{m}</option>
              ))}
            </Select>
          )}
        </Field>
        <Field label="מספר אסמכתה">{(p) => <Input {...p} value={f.reference} onChange={set("reference")} />}</Field>
        <Field label="הערות" className="sm:col-span-2">
          {(p) => <Textarea {...p} value={f.notes} onChange={set("notes")} />}
        </Field>
        <Field label="מסמך מצורף (PDF או תמונה)" className="sm:col-span-2">
          {(p) => <input {...p} type="file" accept="application/pdf,image/jpeg,image/png,image/webp" className="text-[13px]" onChange={(e) => (setFile(e.target.files?.[0] ?? null), setDocumentId(null))} />}
        </Field>
        {over && (
          <Field label="הסכום גבוה מהיתרה. סיבה" className="sm:col-span-2" required>
            {(p) => <Input {...p} value={f.overReason} onChange={set("overReason")} />}
          </Field>
        )}
      </div>
    </Dialog>
  );
}
