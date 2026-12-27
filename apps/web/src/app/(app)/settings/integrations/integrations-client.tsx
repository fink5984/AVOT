"use client";

import { useCallback, useEffect, useState } from "react";
import { PlugZap } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox, Field, Input, Select } from "@/components/ui/field";
import { Panel } from "@/components/ui/misc";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";
import { fmt } from "@/i18n";
import { CONNECTION_STATUS_LABEL } from "@/lib/bidspirit-labels";
import type { ConnectionDto } from "@/server/bidspirit/connection";

export function IntegrationsClient({ initial }: { initial: ConnectionDto[] }) {
  return (
    <div className="max-w-3xl space-y-6">
      <div>
        <h2 className="text-[17px] font-semibold">Bidspirit</h2>
        <p className="mt-1 text-[13.5px] leading-relaxed text-muted">חיבור לכל בית מכירות בנפרד. אבות היא מקור המידע של הקטלוג; ביטספיריט הוא המקום שבו הוא מתפרסם.</p>
      </div>
      {initial.map((c) => (
        <HouseConnection key={c.houseId} initial={c} />
      ))}
    </div>
  );
}

function HouseConnection({ initial }: { initial: ConnectionDto }) {
  const toast = useToast();
  const [c, setC] = useState(initial);
  const [busy, setBusy] = useState<string | null>(null);
  const [form, setForm] = useState(() => formOf(initial));
  const [code, setCode] = useState("");
  const [via, setVia] = useState<"totp" | "phone">("phone");
  const [confirm, setConfirm] = useState("");
  const url = `/api/integrations/bidspirit/connections/${c.houseId}`;
  const real = form.mode !== "MOCK";

  async function run(key: string, fn: () => Promise<ConnectionDto>, done?: (c: ConnectionDto) => string, failed?: (c: ConnectionDto) => boolean) {
    setBusy(key);
    try {
      const next = await fn();
      setC(next);
      setForm(formOf(next));
      if (done) toast[failed?.(next) ? "warning" : "success"](done(next));
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }
  const save = () =>
    run(
      "save",
      () =>
        api<ConnectionDto>(url, {
          method: "PUT",
          json: {
            mode: form.mode,
            ...(real ? { baseUrl: form.baseUrl, user: form.user, password: form.password, token: form.token, webhookSecret: form.webhookSecret } : {}),
            settings: form.settings,
          },
        }),
      () => "ההגדרות נשמרו",
    );

  return (
    <Panel
      title={c.houseName}
      actions={<Badge tone={!c.configured ? "neutral" : c.mode === "MOCK" ? "info" : c.status === "OK" ? "green" : "warn"}>{!c.configured ? "לא מוגדר" : c.mode === "MOCK" ? "סימולציה" : CONNECTION_STATUS_LABEL[c.status]}</Badge>}
      bodyClassName="space-y-5 p-5"
    >
      <div className="space-y-4" data-testid={`connection-${c.houseName}`}>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="מצב">
            {(p) => (
              <Select {...p} value={form.mode} onChange={(e) => setForm({ ...form, mode: e.target.value as ConnectionDto["mode"] })}>
                {c.mockAllowed && <option value="MOCK">סימולציה (ללא שרת אמיתי)</option>}
                <option value="TEST">בדיקה (TEST)</option>
                <option value="LIVE">חי (LIVE)</option>
              </Select>
            )}
          </Field>
          {real && (
            <Field label="כתובת סביבת ה-API" hint={form.mode === "TEST" ? "למשל https://otzarot-qa.bidspirit.com" : "למשל https://otzarot.bidspirit.com"}>
              {(p) => <Input {...p} dir="ltr" value={form.baseUrl} onChange={(e) => setForm({ ...form, baseUrl: e.target.value })} />}
            </Field>
          )}
        </div>

        {real && (
          <>
            <fieldset className="grid gap-3 sm:grid-cols-2">
              <legend className="mb-2 text-[13px] font-semibold">API של ממשק הניהול (נדרש להעלאת פריטים ותמונות)</legend>
              <Field label="משתמש מנהל">{(p) => <Input {...p} dir="ltr" autoComplete="off" value={form.user} onChange={(e) => setForm({ ...form, user: e.target.value })} />}</Field>
              <Field label="סיסמה" hint={c.hasPassword ? "שמורה. להשאיר ריק כדי לא לשנות." : undefined}>
                {(p) => <Input {...p} dir="ltr" type="password" autoComplete="new-password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />}
              </Field>
            </fieldset>
            <fieldset>
              <legend className="mb-2 text-[13px] font-semibold">API רשמי (לא חובה)</legend>
              <Field label="טוקן" hint={c.hasToken ? "שמור. להשאיר ריק כדי לא לשנות." : "נוצר בלוח הניהול של ביטספיריט (בית המכירות ← Api), יחד עם כתובת ה-IP של השרת. עם טוקן, קריאת המכירות לא צריכה סיסמה או קוד אימות."}>
                {(p) => <Input {...p} dir="ltr" type="password" autoComplete="new-password" value={form.token} onChange={(e) => setForm({ ...form, token: e.target.value })} />}
              </Field>
            </fieldset>
          </>
        )}

        <fieldset className="grid gap-3 sm:grid-cols-2">
          <legend className="mb-2 text-[13px] font-semibold">מה נשלח</legend>
          <Field label="אילו תמונות">
            {(p) => (
              <Select {...p} value={form.settings.pictures} onChange={(e) => setForm({ ...form, settings: { ...form.settings, pictures: e.target.value as "catalog" | "all" } })}>
                <option value="catalog">תמונות הקטלוג שנבחרו ללוט</option>
                <option value="all">כל התמונות של הספרים</option>
              </Select>
            )}
          </Field>
          <Checkbox label="תמונת השער המעוצבת ראשונה" checked={form.settings.includeCover} onChange={(e) => setForm({ ...form, settings: { ...form.settings, includeCover: e.target.checked } })} />
          <Checkbox label="כל פריט בתצוגה גדולה" checked={form.settings.largeDisplay} onChange={(e) => setForm({ ...form, settings: { ...form.settings, largeDisplay: e.target.checked } })} />        </fieldset>

        <div className="flex flex-wrap gap-2">
          <Button variant="primary" loading={busy === "save"} onClick={save}>
            שמירה
          </Button>
          {c.configured && (
            <Button icon={<PlugZap />} loading={busy === "test"} onClick={() => run("test", () => api<ConnectionDto>(`${url}/test`, { method: "POST", json: {} }), (n) => CONNECTION_STATUS_LABEL[n.status] ?? "נבדק", (n) => n.status !== "OK")}>
              בדיקת חיבור
            </Button>
          )}
          {c.configured && (c.hasPassword || c.hasToken) && (
            <Button variant="danger" loading={busy === "disconnect"} onClick={() => run("disconnect", () => api<ConnectionDto>(url, { method: "DELETE" }), () => "החיבור נותק ופרטי ההתחברות נמחקו")}>
              ניתוק
            </Button>
          )}
        </div>
        {c.statusMessage && (
          <p className="text-[13px] text-muted">
            {c.statusMessage}
            {c.checkedAt && ` · ${fmt.dateTime(c.checkedAt)}`}
            {c.accountLabel && ` · ${c.accountLabel}`}
          </p>
        )}

        {c.status === "MFA_REQUIRED" && (
          <div className="flex flex-wrap items-end gap-3 rounded-lg bg-warn-soft p-4" data-testid="mfa-box">
            {via === "phone" && (
              <Button loading={busy === "send"} onClick={() => run("send", () => api<ConnectionDto>(`${url}/mfa/send`, { method: "POST", json: {} }), () => "הקוד נשלח לטלפון")}>
                שליחת קוד לטלפון
              </Button>
            )}
            <Field label="קוד אימות דו-שלבי" className="w-48">
              {(p) => <Input {...p} dir="ltr" inputMode="numeric" value={code} onChange={(e) => setCode(e.target.value)} />}
            </Field>
            <Field label="מקור הקוד" className="w-48">
              {(p) => (
                <Select {...p} value={via} onChange={(e) => setVia(e.target.value as "totp" | "phone")}>
                  <option value="totp">אפליקציית אימות</option>
                  <option value="phone">הודעה לטלפון</option>
                </Select>
              )}
            </Field>
            <Button variant="primary" loading={busy === "mfa"} disabled={!code} onClick={() => run("mfa", () => api<ConnectionDto>(`${url}/mfa`, { method: "POST", json: { code, via } }), () => "אומת")}>
              אישור
            </Button>
          </div>
        )}

        {c.configured && c.mode !== "MOCK" && (
          <div className="space-y-3 rounded-lg border border-rule p-4">
            <h3 className="text-[13.5px] font-semibold">כתיבה לשרת אמיתי: {c.writesEnabled && c.serverAllowsWrites ? <span className="text-danger">פעילה</span> : "כבויה"}</h3>
            {!c.serverAllowsWrites && <p className="text-[12.5px] text-muted">השרת עצמו חוסם כתיבה (משתנה הסביבה BIDSPIRIT_LIVE_WRITES אינו true).</p>}
            {c.writesEnabled ? (
              <Button loading={busy === "writes"} onClick={() => run("writes", () => api<ConnectionDto>(`${url}/writes`, { method: "POST", json: { enabled: false } }), () => "הכתיבה כובתה")}>
                כיבוי הכתיבה
              </Button>
            ) : (
              <div className="flex flex-wrap items-end gap-3">
                <Field label="להפעלה, הקלידו את שם השרת" className="w-64">
                  {(p) => <Input {...p} dir="ltr" value={confirm} placeholder={c.baseUrl.replace("https://", "")} onChange={(e) => setConfirm(e.target.value)} />}
                </Field>
                <Button variant="danger" loading={busy === "writes"} disabled={!confirm} onClick={() => run("writes", () => api<ConnectionDto>(`${url}/writes`, { method: "POST", json: { enabled: true, confirm } }), () => "הכתיבה הופעלה")}>
                  הפעלת כתיבה
                </Button>
              </div>
            )}
          </div>
        )}

        {c.configured && c.mode !== "MOCK" && <Webhook c={c} form={form} setForm={setForm} />}

        {c.configured && <SmokeTest url={url} connection={c} onDone={() => void api<{ connections: ConnectionDto[] }>("/api/integrations/bidspirit/connections").then((r) => setC(r.connections.find((x) => x.houseId === c.houseId) ?? c))} />}
        {c.configured && c.mode === "MOCK" && <MockControls url={`${url}/mock`} />}
      </div>
    </Panel>
  );
}

interface Delivery {
  id: string;
  at: string;
  data: { event?: string; saleId?: string; status?: string; summary?: string; needsAttention?: boolean; newCustomer?: boolean; lots?: { lotNumber: string | null; outcome: string; price?: string; message?: string }[] };
}

const OUTCOME_LABEL: Record<string, string> = { SOLD: "נרשם כנמכר", UNCHANGED: "כבר היה רשום", CONFLICT: "דורש טיפול", NO_LOT: "לוט לא מוכר", NO_PRICE: "בלי מחיר" };

/** Where Bidspirit posts its sale notices, the secret that proves it is Bidspirit, and what arrived lately. */
function Webhook({ c, form, setForm }: { c: ConnectionDto; form: ReturnType<typeof formOf>; setForm: (f: ReturnType<typeof formOf>) => void }) {
  const [rows, setRows] = useState<Delivery[] | null>(null);
  const [origin, setOrigin] = useState("");
  const [checking, setChecking] = useState(false);
  const [check, setCheck] = useState<string[] | null>(null);
  const runCheck = async () => {
    setChecking(true);
    try {
      const r = await api<{ ran: boolean; reason?: string; sales?: { summary: string }[] }>("/api/integrations/bidspirit/connections/" + c.houseId + "/bills-check", { method: "POST", json: {} });
      setCheck(r.ran ? (r.sales?.length ? r.sales.map((x) => x.summary) : ["אין לוטים שנמכרו בביטספיריט במכירה המקושרת"]) : [r.reason ?? "הבדיקה לא רצה"]);
      load();
    } catch (e) {
      setCheck([errorMessage(e)]);
    } finally {
      setChecking(false);
    }
  };
  const load = useCallback(() => void api<{ deliveries: Delivery[] }>("/api/integrations/bidspirit/connections/" + c.houseId + "/deliveries").then((r) => setRows(r.deliveries)).catch(() => setRows([])), [c.houseId]);
  useEffect(() => {
    setOrigin(window.location.origin);
    load();
  }, [load]);
  return (
    <fieldset className="space-y-3 rounded-lg border border-rule p-4" data-testid="webhook-box">
      <legend className="px-1 text-[13px] font-semibold">התראות על מכירות מביטספיריט (וובהוק)</legend>
      <p className="text-[12.5px] leading-relaxed text-muted">כשביטספיריט מנפיקה חשבון לקונה, היא שולחת לכאן את הקנייה: כל ספר שנמכר נרשם כנמכר במחירו, ומשויך ללקוח. כתובת ההתראות מוזנת בביטספיריט (בית המכירות ← Api ← Webhook url).</p>
      <Field label="כתובת להזנה בביטספיריט">{(p) => <Input {...p} dir="ltr" readOnly value={`${origin}/api/integrations/bidspirit/webhook/${c.houseId}`} onFocus={(e) => e.currentTarget.select()} />}</Field>
      <Field label="סוד חתימה (Signing secret)" hint={c.hasWebhookSecret ? "שמור. להשאיר ריק כדי לא לשנות. נשמר בשמירה הכללית למעלה." : "מועתק מביטספיריט (Generate new secret) ונשמר כאן בשמירה הכללית למעלה, לפני שמזינים את הכתובת שם."}>
        {(p) => <Input {...p} dir="ltr" type="password" autoComplete="new-password" value={form.webhookSecret} onChange={(e) => setForm({ ...form, webhookSecret: e.target.value })} />}
      </Field>
      <div className="flex items-center justify-between">
        <h4 className="text-[13px] font-semibold">מה התקבל לאחרונה</h4>
        <div className="flex gap-2">
          <Button onClick={runCheck} loading={checking} data-testid="bills-check">בדיקת זוכים ללא חשבון</Button>
          <Button onClick={load}>רענון</Button>
        </div>
      </div>
      {check && (
        <div className="rounded-md border border-rule p-3 text-[12.5px]" data-testid="bills-check-result">
          {check.map((t, i) => <p key={i} className={i ? "mt-1" : ""}>{t}</p>)}
        </div>
      )}
      {rows === null ? (
        <p className="text-[12.5px] text-muted">טוען…</p>
      ) : rows.length === 0 ? (
        <p className="text-[12.5px] text-muted">עוד לא התקבלה התראה.</p>
      ) : (
        <ul className="space-y-2">
          {rows.map((r) => (
            <li key={r.id} className="rounded-md bg-surface-2 p-3 text-[12.5px]">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-muted">{fmt.dateTime(r.at)}</span>
                {r.data.saleId && <span dir="ltr">{r.data.saleId}</span>}
                {r.data.status && <Badge tone="neutral">{r.data.status}</Badge>}
                {r.data.needsAttention && <Badge tone="warn">דורש טיפול</Badge>}
              </div>
              <p className="mt-1">{r.data.summary}</p>
              {r.data.lots?.length ? (
                <ul className="mt-1 space-y-0.5 text-muted">
                  {r.data.lots.map((l, i) => (
                    <li key={i}>
                      לוט {l.lotNumber ?? "?"}: {OUTCOME_LABEL[l.outcome] ?? l.outcome}
                      {l.price ? ` · ${l.price}` : ""}
                      {l.message ? ` · ${l.message}` : ""}
                    </li>
                  ))}
                </ul>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </fieldset>
  );
}

const formOf = (c: ConnectionDto) => ({ mode: c.configured ? c.mode : ((c.mockAllowed ? "MOCK" : "TEST") as ConnectionDto["mode"]), baseUrl: c.baseUrl, user: c.user, password: "", token: "", webhookSecret: "", settings: c.settings });

interface MockViewData {
  faults: { op: string; kind: string; times: number }[];
  sales: { id: string; number: string; name: string; published: boolean; currency: string; lots: { id: string; itemIndex: string; title: string; price: string; images: number }[] }[];
}

const FAULTS = [
  { value: "saveAuctionLot|reject", label: "שמירת פריט נדחית" },
  { value: "uploadFileFromBinaryData|http500", label: "תקלת שרת בהעלאת תמונה" },
  { value: "saveAuctionLot|lost_response", label: "התשובה על שמירת פריט הולכת לאיבוד" },
  { value: "saveAuctionLot|not_json", label: "התשובה על שמירת פריט היא עמוד ולא נתונים (הפריט נשמר)" },
  { value: "saveAuctionLot|session_expired", label: "ההתחברות פגה" },
  { value: "uploadFileFromBinaryData|rate_limit", label: "הגבלת קצב" },
  { value: "saveAuctionLot|mfa", label: "נדרש קוד אימות (הקוד: 123456)" },
  { value: "saveAuctionLot|corrupt", label: "התיאור נשמר קטוע" },
];

/** What the simulated platform holds, and buttons that make it misbehave: for rehearsing before the real thing. */
function MockControls({ url }: { url: string }) {
  const toast = useToast();
  const [data, setData] = useState<MockViewData | null>(null);
  const [fault, setFault] = useState(FAULTS[0]!.value);
  const [edit, setEdit] = useState({ saleId: "", itemIndex: "", value: "" });
  const load = useCallback(() => api<MockViewData>(url).then(setData, () => undefined), [url]);
  useEffect(() => void load(), [load]);
  const send = (body: object, done: string) =>
    api<MockViewData>(url, { method: "POST", json: body }).then(
      (d) => (setData(d), toast.success(done)),
      (e) => toast.error(errorMessage(e)),
    );

  return (
    <details className="rounded-lg border border-rule p-4" data-testid="mock-controls">
      <summary className="cursor-pointer text-[13.5px] font-semibold" onClick={() => void load()}>
        הסימולטור: מה יש בו, ותקלות לתרגול
      </summary>
      <div className="mt-3 space-y-4 text-[13px]">
        {data?.sales.map((s) => (
          <div key={s.id}>
            <p className="font-medium">
              מכירה <span className="num">{s.number}</span> · {s.name} · <span className="num">{s.lots.length}</span> פריטים{s.published ? " · מפורסמת" : ""}
            </p>
            {s.lots.length > 0 && (
              <ul className="mt-1 max-h-48 overflow-y-auto text-muted">
                {s.lots.map((l) => (
                  <li key={l.id}>
                    <span className="num">{l.itemIndex}</span> · {l.title} · <span className="num">${l.price}</span> · <span className="num">{l.images}</span> תמונות
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}
        <div className="flex flex-wrap items-end gap-2">
          <Field label="תקלה בפעם הבאה" className="w-72">
            {(p) => (
              <Select {...p} value={fault} onChange={(e) => setFault(e.target.value)}>
                {FAULTS.map((f) => (
                  <option key={f.value} value={f.value}>
                    {f.label}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Button size="sm" onClick={() => void send({ action: "fault", op: fault.split("|")[0], kind: fault.split("|")[1], times: 1 }, "התקלה תופעל בפעולה הבאה")}>
            הוספה
          </Button>
          <Button size="sm" onClick={() => void send({ action: "clearFaults" }, "התקלות נוקו")}>
            ניקוי תקלות
          </Button>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <Field label="שינוי כותרת ישירות בסימולטור · מכירה" className="w-52">
            {(p) => (
              <Select {...p} value={edit.saleId} onChange={(e) => setEdit({ ...edit, saleId: e.target.value })}>
                <option value="">בחרו</option>
                {data?.sales.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.number} · {s.name}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Field label="מספר לוט" className="w-24">
            {(p) => <Input {...p} value={edit.itemIndex} onChange={(e) => setEdit({ ...edit, itemIndex: e.target.value })} />}
          </Field>
          <Field label="כותרת חדשה" className="w-52">
            {(p) => <Input {...p} value={edit.value} onChange={(e) => setEdit({ ...edit, value: e.target.value })} />}
          </Field>
          <Button size="sm" disabled={!edit.saleId || !edit.itemIndex} onClick={() => void send({ action: "editLot", ...edit, field: "mainLangName" }, "הכותרת שונתה בסימולטור")}>
            שינוי
          </Button>
        </div>
        <Button size="sm" variant="danger" onClick={() => window.confirm("למחוק את כל תוכן הסימולטור? קטלוגים שקושרו למכירות שבו ינותקו.") && void send({ action: "reset" }, "הסימולטור אופס")}>
          איפוס הסימולטור
        </Button>
      </div>
    </details>
  );
}

interface SmokeResult {
  report: { steps: { step: string; ok: boolean | null; detail: string }[] };
  markdown: string;
}

/**
 * "ניסוי חי מבוקר": first reading only; writing creates two clearly marked test lots in an unpublished sale and records
 * which operations really worked. Optional: syncing does not depend on it.
 */
function SmokeTest({ url, connection, onDone }: { url: string; connection: ConnectionDto; onDone: () => void }) {
  const toast = useToast();
  const [form, setForm] = useState({ saleId: "", confirm: "", index: "9001", assumeUnpublished: false, removeImage: false, createSale: false, tags: false, seller: "", createSeller: false });
  const [busy, setBusy] = useState<"read" | "write" | null>(null);
  const [result, setResult] = useState<SmokeResult | null>(null);
  const mock = connection.mode === "MOCK";
  const writable = mock || (connection.writesEnabled && connection.serverAllowsWrites);

  async function run(write: boolean) {
    setBusy(write ? "write" : "read");
    setResult(null);
    try {
      const r = await api<SmokeResult>(`${url}/smoke`, {
        method: "POST",
        json: { saleId: form.saleId || undefined, write, ...(write ? { confirm: form.confirm, index: Number(form.index), assumeUnpublished: form.assumeUnpublished, removeImage: form.removeImage, createSale: form.createSale, tags: form.tags, seller: form.seller || undefined, createSeller: form.createSeller } : {}) },
      });
      setResult(r);
      onDone();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }
  const download = () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([result!.markdown], { type: "text/markdown;charset=utf-8" }));
    a.download = "bidspirit-smoke.md";
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    <details className="rounded-lg border border-rule p-4" data-testid="smoke-test">
      <summary className="cursor-pointer text-[13.5px] font-semibold">ניסוי חי מבוקר (אופציונלי: לא נדרש כדי לסנכרן)</summary>
      <div className="mt-3 space-y-4 text-[13px]">
        <p className="leading-relaxed text-muted">
          {mock ? "בסימולציה זהו תרגול בלבד, והוא אינו מאמת דבר מול ביטספיריט." : "שלב 1 קורא בלבד. שלב 2 יוצר שני פריטי ניסיון מסומנים במכירה לא מפורסמת, ובסופו מוחק אותם."}
        </p>
        <div className="flex flex-wrap items-end gap-3">
          <Field label="מזהה המכירה לניסוי" className="w-48">
            {(p) => <Input {...p} dir="ltr" inputMode="numeric" value={form.saleId} onChange={(e) => setForm({ ...form, saleId: e.target.value })} />}
          </Field>
          <Button loading={busy === "read"} disabled={!!busy} onClick={() => void run(false)}>
            שלב 1: קריאה בלבד
          </Button>
        </div>
        <fieldset className="space-y-3 rounded-md border border-rule p-3" disabled={!writable}>
          <legend className="px-1 font-semibold">שלב 2: ניסוי כתיבה {!writable && <span className="font-normal text-muted">(הכתיבה כבויה)</span>}</legend>
          <div className="flex flex-wrap items-end gap-3">
            <Field label="לאישור, הקלידו שוב את מזהה המכירה" className="w-64">
              {(p) => <Input {...p} dir="ltr" value={form.confirm} onChange={(e) => setForm({ ...form, confirm: e.target.value })} />}
            </Field>
            <Field label="מספר לוט ראשון לניסוי" className="w-40">
              {(p) => <Input {...p} dir="ltr" value={form.index} onChange={(e) => setForm({ ...form, index: e.target.value })} />}
            </Field>
            <Field label="מספר מוכר לניסוי השיוך" className="w-48">
              {(p) => <Input {...p} dir="ltr" inputMode="numeric" value={form.seller} onChange={(e) => setForm({ ...form, seller: e.target.value })} />}
            </Field>
          </div>
          <div className="flex flex-wrap gap-x-5 gap-y-2">
            <Checkbox label="בדקתי: המכירה לא מפורסמת" checked={form.assumeUnpublished} onChange={(e) => setForm({ ...form, assumeUnpublished: e.target.checked })} />
            <Checkbox label="לבדוק גם מחיקת תמונה (של הניסוי)" checked={form.removeImage} onChange={(e) => setForm({ ...form, removeImage: e.target.checked })} />
            <Checkbox label="לבדוק גם פתיחת מכירה (תיפתח מכירת ניסיון מוסתרת, שתמחקו ידנית)" checked={form.createSale} onChange={(e) => setForm({ ...form, createSale: e.target.checked })} />
            <Checkbox label="לבדוק גם פתיחת מוכר (ייפתח מוכר ניסיון, שתמחקו ידנית)" checked={form.createSeller} onChange={(e) => setForm({ ...form, createSeller: e.target.checked })} />
            <Checkbox label="לבדוק גם תגיות" checked={form.tags} onChange={(e) => setForm({ ...form, tags: e.target.checked })} />
          </div>
          <Button variant="danger" loading={busy === "write"} disabled={!!busy || !form.saleId || form.confirm !== form.saleId} onClick={() => void run(true)}>
            הרצת ניסוי הכתיבה
          </Button>
        </fieldset>
        {result && (
          <div className="space-y-2" data-testid="smoke-result">
            <ul className="space-y-1">
              {result.report.steps.map((s, i) => (
                <li key={i} className={s.ok === false ? "text-danger" : s.ok ? "text-ink" : "text-muted"}>
                  {s.ok === null ? "·" : s.ok ? "✓" : "✗"} {s.step}
                  {s.detail && <span className="text-muted">: {s.detail}</span>}
                </li>
              ))}
            </ul>
            <Button size="sm" onClick={download}>
              הורדת הדוח
            </Button>
          </div>
        )}
      </div>
    </details>
  );
}
