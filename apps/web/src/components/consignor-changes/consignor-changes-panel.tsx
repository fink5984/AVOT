"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertTriangle, Check, History, Pencil, PlayCircle, UserRound, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox, Input, Textarea } from "@/components/ui/field";
import { RichTextEditor } from "@/components/ui/rich-text";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { CHANGE_STATUS_LABEL, CHANGE_STATUS_TONE, EVENT_LABEL, FIELD_DECISION_LABEL, FIELD_LABEL, type ChangeStatus } from "@/lib/consignor-change-labels";
import { plainText, segmentsFor, type Segment } from "@/lib/rich-text";
import { fmt } from "@/i18n";
import type { ChangeRequestDto, ItemConsignorChanges } from "@/server/services/consignor-changes";
import { DiffLegend, DiffView } from "./diff-view";

type Field = "headline" | "description";
type Text = { headline: string | null; description: string | null; format: Segment[] | null };
const textOf = (t: Text, f: Field) => (f === "headline" ? { text: t.headline, segs: null } : { text: t.description, segs: t.format });

const dt = (iso: string) => fmt.dateTime(new Date(iso));

/** Top-of-page notice: "המפקיד הציע שינויים" (not approved yet), linking to the panel. */
export function ConsignorChangesBanner({ status, consignor, bookLabel }: { status: ChangeStatus; consignor: string; bookLabel?: string }) {
  return (
    <a
      href="#consignor-changes"
      className="flex items-center gap-3 rounded-lg border border-accent/35 bg-accent-soft px-4 py-2.5 text-[13.5px] text-accent-2 transition-colors hover:bg-[#fbe4da]"
      data-testid="consignor-changes-banner"
    >
      <UserRound className="size-4 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1">
        <strong className="font-semibold">המפקיד הציע שינויים</strong>
        {bookLabel ? <> ({bookLabel})</> : null} · {consignor} · <span className="font-medium">{status === "IN_REVIEW" ? "בטיפול, טרם אושרו" : "טרם אושרו"}</span>
      </span>
      <span className="shrink-0 font-medium underline underline-offset-2">להשוואה</span>
    </a>
  );
}

function TargetNote({ target, fields }: { target: ItemConsignorChanges["target"]; fields: Field[] }) {
  let tone: "info" | "warn" = "info";
  let body: React.ReactNode;
  if (target.kind === "none") body = <>הספר אינו משויך לקטלוג: האישור יעדכן את נוסח הספר במלאי.</>;
  else if (target.kind === "ended") {
    tone = "warn";
    body = (
      <>
        הספר היה בקטלוג <Link className="font-medium underline" href={`/lots/${target.lotId}`}>{target.catalogNumber} · פריט {target.lotNumber}</Link> שהסתיים. הנוסח שפורסם שם הוא היסטוריה ולא ישתנה; האישור יעדכן את נוסח הספר במלאי בלבד.
      </>
    );
  } else if (target.kind === "combined") {
    tone = "warn";
    body = (
      <>
        הספר בלוט משולב (<Link className="font-medium underline" href={`/lots/${target.lotId}`}>קטלוג {target.catalogNumber} · פריט {target.lotNumber}</Link>). האישור יעדכן את הנוסח של הספר עצמו בלבד; התיאור המשותף של הלוט לא ישתנה. אם צריך, עדכנו אותו ידנית בדף הלוט.
      </>
    );
  } else if (!target.open) {
    tone = "warn";
    body = <>הפריט בקטלוג {target.catalogNumber} (פריט {target.lotNumber}) כבר הוצע, נמכר או שהקטלוג בארכיון: הנוסח בקטלוג לא ישתנה. האישור יעדכן את נוסח הספר במלאי בלבד.</>;
  } else {
    const follows = fields.filter((f) => (f === "headline" ? target.headlineSynced : target.descriptionSynced));
    const dedicated = fields.filter((f) => !follows.includes(f));
    body = (
      <>
        {follows.length > 0 && (
          <>
            האישור יעדכן את נוסח הספר במלאי ואת הפריט בקטלוג <Link className="font-medium underline" href={`/lots/${target.lotId}`}>{target.catalogNumber} · פריט {target.lotNumber}</Link> ({follows.map((f) => FIELD_LABEL[f]).join(", ")}).{" "}
          </>
        )}
        {dedicated.length > 0 && <>ל{dedicated.map((f) => FIELD_LABEL[f]).join(" ול")} יש בקטלוג נוסח ייעודי שונה מנוסח הספר: הוא לא ישתנה אלא אם תבחרו בכך למטה. </>}
        {target.catalogStatus === "ACTIVE" && follows.length > 0 && (
          <span className="mt-1 block font-medium text-warn">הקטלוג פעיל. אם כבר יוצא לאתר המכירות, יש לייצא או לעדכן אותו שם מחדש לאחר האישור.</span>
        )}
      </>
    );
    if (target.catalogStatus === "ACTIVE") tone = "warn";
  }
  return <div className={cn("rounded-md px-3 py-2 text-[12.5px]", tone === "warn" ? "bg-warn-soft text-[#6b4105]" : "bg-info-soft text-[#16406f]")}>{body}</div>;
}

function FieldBlock({
  field,
  req,
  official,
  conflict,
  decision,
  setDecision,
  editing,
  setEditing,
  edited,
  setEdited,
  canDecide,
}: {
  field: Field;
  req: ChangeRequestDto;
  official: Text;
  conflict: boolean;
  decision: "approve" | "reject";
  setDecision: (d: "approve" | "reject") => void;
  editing: boolean;
  setEditing: (v: boolean) => void;
  edited: { text: string; segs: Segment[] };
  setEdited: (v: { text: string; segs: Segment[] }) => void;
  canDecide: boolean;
}) {
  const name = FIELD_LABEL[field];
  return (
    <div className={cn("rounded-lg border bg-paper", decision === "reject" ? "border-rule opacity-80" : "border-rule-strong")} data-testid={`consignor-field-${field}`}>
      <div className="flex flex-wrap items-center gap-2 border-b border-rule px-4 py-2">
        <h4 className="text-[13.5px] font-semibold">{name}</h4>
        {conflict && <Badge tone="danger">התנגשות</Badge>}
        {canDecide && (
          <div className="ms-auto flex items-center gap-1" role="radiogroup" aria-label={`החלטה על ${name}`}>
            <button
              type="button"
              role="radio"
              aria-checked={decision === "approve"}
              onClick={() => setDecision("approve")}
              className={cn("inline-flex h-7 items-center gap-1 rounded-md border px-2.5 text-[12.5px] font-medium", decision === "approve" ? "border-green bg-green-soft text-green-2" : "border-rule-strong text-ink-2 hover:bg-stone-2")}
            >
              <Check className="size-3.5" /> לאשר
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={decision === "reject"}
              onClick={() => setDecision("reject")}
              className={cn("inline-flex h-7 items-center gap-1 rounded-md border px-2.5 text-[12.5px] font-medium", decision === "reject" ? "border-danger bg-danger-soft text-danger" : "border-rule-strong text-ink-2 hover:bg-stone-2")}
            >
              <X className="size-3.5" /> לדחות
            </button>
          </div>
        )}
      </div>
      <div className="space-y-3 px-4 py-3">
        {conflict ? (
          <>
            <div>
              <div className="mb-1 text-[12px] font-medium text-danger">הנוסח הרשמי השתנה מאז שהמפקיד התחיל לערוך — מה השתנה ברשמי:</div>
              <DiffView before={textOf(req.base, field)} after={textOf(official, field)} single={field === "headline"} />
            </div>
            <div>
              <div className="mb-1 text-[12px] font-medium text-muted">מה המפקיד שינה (לעומת הנוסח שממנו התחיל):</div>
              <DiffView before={textOf(req.base, field)} after={textOf(req.proposed, field)} single={field === "headline"} />
            </div>
            <div>
              <div className="mb-1 text-[12px] font-medium text-muted">הנוסח הרשמי הנוכחי מול הצעת המפקיד:</div>
              <DiffView before={textOf(official, field)} after={textOf(req.proposed, field)} single={field === "headline"} testId={`consignor-diff-${field}`} />
            </div>
          </>
        ) : (
          <DiffView before={textOf(req.base, field)} after={textOf(req.proposed, field)} single={field === "headline"} testId={`consignor-diff-${field}`} />
        )}
        {canDecide && decision === "approve" && (
          <div>
            {!editing ? (
              <button type="button" className="inline-flex items-center gap-1 text-[12.5px] font-medium text-ink-2 hover:underline" onClick={() => setEditing(true)}>
                <Pencil className="size-3.5" /> עריכה לפני אישור
              </button>
            ) : (
              <div className="space-y-2 rounded-md bg-stone-2 p-3">
                <div className="flex items-center justify-between text-[12px] text-muted">
                  <span>הנוסח הסופי שיאושר (הצעת המפקיד נשמרת כפי שנשלחה)</span>
                  <button type="button" className="hover:underline" onClick={() => setEditing(false)}>
                    ביטול העריכה
                  </button>
                </div>
                {field === "headline" ? (
                  <Input value={edited.text} onChange={(e) => setEdited({ text: e.target.value, segs: [{ t: e.target.value }] })} aria-label="הכותרת הסופית" maxLength={500} />
                ) : (
                  <RichTextEditor value={edited.segs} onChange={(segs) => setEdited({ text: plainText(segs), segs })} rows={6} aria-label="התיאור הסופי" />
                )}
                <div className="text-[12px] font-medium text-muted">הנוסח הרשמי הנוכחי מול הנוסח הסופי:</div>
                <DiffView before={textOf(official, field)} after={{ text: edited.text, segs: field === "description" ? edited.segs : null }} single={field === "headline"} />
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function OpenRequest({ itemId, data, req }: { itemId: string; data: ItemConsignorChanges; req: ChangeRequestDto }) {
  const router = useRouter();
  const toast = useToast();
  const fields = req.changedFields.filter((f): f is Field => f === "headline" || f === "description");
  const [decision, setDecision] = useState<Record<Field, "approve" | "reject">>({ headline: "approve", description: "approve" });
  const [editing, setEditing] = useState<Record<Field, boolean>>({ headline: false, description: false });
  const [edited, setEdited] = useState<Record<Field, { text: string; segs: Segment[] }>>({
    headline: { text: req.proposed.headline ?? "", segs: [{ t: req.proposed.headline ?? "" }] },
    description: { text: req.proposed.description ?? "", segs: segmentsFor(req.proposed.description, req.proposed.format) },
  });
  const [reason, setReason] = useState("");
  const [updateLot, setUpdateLot] = useState(false);
  const [conflictChecked, setConflictChecked] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const conflict = data.conflict as Field[];
  const approving = fields.filter((f) => decision[f] === "approve");
  const conflictOpen = approving.some((f) => conflict.includes(f));
  const t = data.target;
  const dedicatedOpen = t.kind === "single" && t.open && !t.synced && approving.some((f) => (f === "headline" ? !t.headlineSynced : !t.descriptionSynced));
  const label = approving.length === 0 ? "דחיית הבקשה" : approving.length === fields.length ? "אישור השינויים" : "אישור חלקי";

  async function run(kind: string, fn: () => Promise<unknown>, done: string) {
    setBusy(kind);
    try {
      await fn();
      toast.success(done);
      router.refresh();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  function submit(all?: "approve" | "reject") {
    const d = all ? { headline: all, description: all } : decision;
    const approve = fields.filter((f) => d[f] === "approve");
    if (approve.some((f) => conflict.includes(f)) && !conflictChecked) {
      toast.error("יש לסמן שבדקתם את ההתנגשות מול הנוסח הרשמי העדכני לפני האישור.");
      return;
    }
    if (approve.length === 0 && !window.confirm("לדחות את הצעת המפקיד? הנוסח הרשמי לא ישתנה, והבקשה תישמר בהיסטוריה.")) return;
    const body: Record<string, unknown> = { expectedDetailsVersion: data.officialVersion, reason: reason.trim() || null, resolveConflict: conflictChecked || undefined, updateLotText: dedicatedOpen && updateLot ? true : undefined };
    for (const f of fields) {
      body[f] =
        d[f] === "reject"
          ? { action: "reject" }
          : editing[f]
            ? f === "headline"
              ? { action: "approve", text: edited.headline.text }
              : { action: "approve", text: edited.description.text, format: edited.description.segs }
            : { action: "approve" };
    }
    const msg = approve.length === 0 ? "הבקשה נדחתה" : approve.length === fields.length ? "השינויים אושרו ונכנסו לנוסח הרשמי" : "השינויים אושרו חלקית";
    void run("decide", () => api(`/api/consignor-changes/${req.id}/decide`, { method: "POST", json: body }), msg);
  }

  return (
    <div className="space-y-4 px-5 py-4">
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-[13px] sm:grid-cols-[auto_1fr_auto_1fr]">
        <dt className="text-muted">מפקיד</dt>
        <dd>
          <Link href={`/consignors/${req.consignor.id}`} className="font-medium hover:underline">
            {req.consignor.name}
          </Link>
        </dd>
        <dt className="text-muted">נשלח על ידי</dt>
        <dd>{req.submittedBy}</dd>
        <dt className="text-muted">מועד שליחה</dt>
        <dd className="num">{dt(req.submittedAt)}</dd>
        <dt className="text-muted">שדות ששונו</dt>
        <dd>{fields.map((f) => FIELD_LABEL[f]).join(", ")}</dd>
        {req.reviewStartedAt && (
          <>
            <dt className="text-muted">בטיפול</dt>
            <dd>
              {req.reviewStartedBy} · <span className="num">{dt(req.reviewStartedAt)}</span>
            </dd>
          </>
        )}
      </dl>

      {conflict.length > 0 && (
        <div className="flex gap-2 rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-[13px] text-danger" role="alert" data-testid="consignor-conflict">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <div>
            <strong>התנגשות:</strong> הנוסח הרשמי ({conflict.map((f) => FIELD_LABEL[f]).join(", ")}) השתנה מאז שהמפקיד התחיל לערוך. אין מיזוג אוטומטי: השוו מול הנוסח הרשמי העדכני, ערכו את הנוסח הסופי לפי הצורך, ורק אז אשרו.
          </div>
        </div>
      )}

      <TargetNote target={data.target} fields={approving.length ? approving : fields} />

      {data.reviewStatus === "APPROVED" && approving.length > 0 && (
        <div className="rounded-md bg-stone-2 px-3 py-2 text-[12.5px] text-ink-2">
          פרטי הספר מאושרים.{" "}
          {data.canKeepApproval ? "אישור התיקונים ישאיר את הספר מאושר, בגרסה החדשה ובשמכם (האישור הקודם נשמר בהיסטוריה)." : "אין לכם הרשאת אישור סופי: אישור התיקונים יחזיר את הספר ל'בבדיקה' ויידרש אישור סופי מחדש."}
        </div>
      )}
      {data.reviewStatus !== "APPROVED" && approving.length > 0 && <div className="rounded-md bg-stone-2 px-3 py-2 text-[12.5px] text-ink-2">אישור התיקונים מכניס אותם לנוסח הרשמי בלבד; הוא אינו מאשר את פרטי הספר כולו.</div>}

      <DiffLegend />

      <div className="space-y-3">
        {fields.map((f) => (
          <FieldBlock
            key={f}
            field={f}
            req={req}
            official={data.official}
            conflict={conflict.includes(f)}
            decision={decision[f]}
            setDecision={(d) => setDecision((x) => ({ ...x, [f]: d }))}
            editing={editing[f]}
            setEditing={(v) => setEditing((x) => ({ ...x, [f]: v }))}
            edited={edited[f]}
            setEdited={(v) => setEdited((x) => ({ ...x, [f]: v }))}
            canDecide={data.canDecide}
          />
        ))}
      </div>

      {data.canDecide && (
        <div className="space-y-3 border-t border-rule pt-4">
          {conflictOpen && <Checkbox label="בדקתי את ההתנגשות מול הנוסח הרשמי העדכני, והנוסח הסופי נכון" checked={conflictChecked} onChange={(e) => setConflictChecked(e.target.checked)} />}
          {dedicatedOpen && <Checkbox label="לעדכן גם את הנוסח הייעודי של הפריט בקטלוג (הנוסח הקודם יישמר בגרסאות)" checked={updateLot} onChange={(e) => setUpdateLot(e.target.checked)} />}
          {fields.some((f) => decision[f] === "reject") && (
            <label className="block text-[12.5px]">
              <span className="mb-1 block text-muted">סיבת הדחייה (תוצג למפקיד, לא חובה)</span>
              <Textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} maxLength={1000} />
            </label>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {req.status === "SUBMITTED" && (
              <Button icon={<PlayCircle />} loading={busy === "start"} disabled={!!busy} onClick={() => void run("start", () => api(`/api/consignor-changes/${req.id}/start`, { method: "POST" }), "הבקשה סומנה כבטיפול")}>
                התחלת טיפול
              </Button>
            )}
            <Button variant={approving.length ? "accent" : "danger"} icon={approving.length ? <Check /> : <X />} loading={busy === "decide"} disabled={!!busy} onClick={() => submit()} data-testid="consignor-decide">
              {label}
            </Button>
            {approving.length > 0 && (
              <Button variant="danger" icon={<X />} disabled={!!busy} onClick={() => submit("reject")}>
                דחיית הבקשה
              </Button>
            )}
            <span className="text-[12px] text-muted">צפייה בבקשה אינה מאשרת אותה. רק לחיצה על אישור משנה את הנוסח הרשמי.</span>
          </div>
        </div>
      )}
      <span className="sr-only" data-item={itemId} />
    </div>
  );
}

function HistoryList({ items }: { items: ChangeRequestDto[] }) {
  return (
    <ol className="divide-y divide-rule">
      {items.map((r) => (
        <li key={r.id} className="px-5 py-3 text-[13px]">
          <details>
            <summary className="flex cursor-pointer flex-wrap items-center gap-2">
              <Badge tone={CHANGE_STATUS_TONE[r.status]}>{CHANGE_STATUS_LABEL[r.status]}</Badge>
              <span className="text-ink-2">{r.changedFields.map((f) => FIELD_LABEL[f]).join(", ")}</span>
              <span className="text-[12px] text-muted">
                נשלח <span className="num">{dt(r.submittedAt)}</span> · {r.submittedBy} ({r.consignor.name})
                {r.decidedAt && (
                  <>
                    {" "}
                    · הוחלט <span className="num">{dt(r.decidedAt)}</span> · {r.decidedBy}
                  </>
                )}
              </span>
            </summary>
            <div className="mt-3 space-y-3">
              {r.rejectionReason && <p className="text-[12.5px] text-muted">סיבת הדחייה: {r.rejectionReason}</p>}
              {r.conflictResolved && <p className="text-[12.5px] text-muted">היה צורך ביישוב התנגשות מול נוסח רשמי שהשתנה.</p>}
              {r.changedFields.map((f) => (
                <div key={f} className="space-y-1.5 rounded-md border border-rule p-3">
                  <div className="text-[12.5px] font-semibold">
                    {FIELD_LABEL[f]}
                    {r.decision?.fields[f] && <span className="ms-2 font-normal text-muted">· {FIELD_DECISION_LABEL[r.decision.fields[f]!]}</span>}
                  </div>
                  <div className="text-[12px] text-muted">הצעת המפקיד (לעומת הנוסח הרשמי שממנו התחיל):</div>
                  <DiffView before={textOf(r.base, f)} after={textOf(r.proposed, f)} single={f === "headline"} />
                  {r.final && r.decision?.fields[f] === "edited" && (
                    <>
                      <div className="text-[12px] text-muted">תיקון העורך לפני האישור (הצעת המפקיד מול הנוסח שאושר):</div>
                      <DiffView before={textOf(r.proposed, f)} after={textOf(r.final, f)} single={f === "headline"} />
                    </>
                  )}
                </div>
              ))}
              <ol className="text-[12px] text-muted">
                {r.events.map((e, i) => (
                  <li key={i}>
                    {EVENT_LABEL[e.kind] ?? e.kind} · <span className="num">{dt(e.at)}</span>
                    {e.by && <> · {e.by}</>}
                  </li>
                ))}
              </ol>
            </div>
          </details>
        </li>
      ))}
    </ol>
  );
}

/**
 * "שינויי המפקיד": separate from the version history and the AI history. Open and prominent while a request waits; a
 * small collapsed history otherwise. The same component on the inventory book page and the catalog lot page.
 */
export function ConsignorChangesPanel({ itemId, data, bookLabel }: { itemId: string; data: ItemConsignorChanges; bookLabel?: string }) {
  const req = data.open;
  if (!req) {
    return (
      <details className="card overflow-hidden" id="consignor-changes" data-testid="consignor-changes-history">
        <summary className="flex min-h-11 cursor-pointer items-center gap-2 px-5 py-2.5 text-[13.5px] font-semibold">
          <History className="size-4 text-muted" />
          שינויי המפקיד{bookLabel ? ` · ${bookLabel}` : ""} <span className="font-normal text-muted">· היסטוריה ({data.history.length})</span>
        </summary>
        <div className="border-t border-rule">
          <HistoryList items={data.history} />
        </div>
      </details>
    );
  }
  return (
    <section id="consignor-changes" className="card scroll-mt-20 overflow-hidden ring-2 ring-accent/30" data-testid="consignor-changes-panel">
      <div className="flex min-h-12 flex-wrap items-center gap-2 border-b border-rule bg-accent-soft/60 px-5 py-2.5">
        <UserRound className="size-4 text-accent-2" />
        <h2 className="text-[14px] font-semibold text-ink">שינויי המפקיד{bookLabel ? ` · ${bookLabel}` : ""}</h2>
        <Badge tone={CHANGE_STATUS_TONE[req.status]}>{CHANGE_STATUS_LABEL[req.status]}</Badge>
        <span className="text-[12px] font-medium text-accent-2">ההצעה טרם אושרה ואינה חלק מהנוסח הרשמי</span>
      </div>
      <OpenRequest itemId={itemId} data={data} req={req} />
      {data.history.length > 0 && (
        <details className="border-t border-rule">
          <summary className="cursor-pointer px-5 py-2.5 text-[13px] font-medium text-ink-2">בקשות קודמות ({data.history.length})</summary>
          <HistoryList items={data.history} />
        </details>
      )}
    </section>
  );
}
