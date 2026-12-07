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
  const [via, setVia] = useState<"totp" | "phone">("totp");
  const [confirm, setConfirm] = useState("");
  const url = `/api/integrations/bidspirit/connections/${c.houseId}`;
  const real = form.mode !== "MOCK";

  async function run(key: string, fn: () => Promise<ConnectionDto>, done?: (c: ConnectionDto) => string) {
    setBusy(key);
    try {
      const next = await fn();
      setC(next);
      setForm(formOf(next));
      if (done) toast.success(done(next));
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
            ...(real ? { baseUrl: form.baseUrl, user: form.user, password: form.password, token: form.token } : {}),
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
              <legend className="mb-2 text-[13px] font-semibold">API רשמי (לא חובה; נדרש רק ליצירת מכירה חדשה)</legend>
              <Field label="טוקן" hint={c.hasToken ? "שמור. להשאיר ריק כדי לא לשנות." : "צריך לבקש מהתמיכה של ביטספיריט להפעיל, ולהוסיף את כתובת ה-IP של השרת."}>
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
          {real && (
            <Field label="גרסת הממשק של ביטספיריט" hint="לעדכן רק אם מופיעה הודעה שהגרסה התעדכנה">
              {(p) => <Input {...p} dir="ltr" value={form.settings.clientVersion} onChange={(e) => setForm({ ...form, settings: { ...form.settings, clientVersion: e.target.value } })} />}
            </Field>
          )}
          <Checkbox label="תמונת השער המעוצבת ראשונה" checked={form.settings.includeCover} onChange={(e) => setForm({ ...form, settings: { ...form.settings, includeCover: e.target.checked } })} />
          <Checkbox label="לשלוח את שדה המצב בנפרד" checked={form.settings.sendCondition} onChange={(e) => setForm({ ...form, settings: { ...form.settings, sendCondition: e.target.checked } })} />
        </fieldset>

        <div className="flex flex-wrap gap-2">
          <Button variant="primary" loading={busy === "save"} onClick={save}>
            שמירה
          </Button>
          {c.configured && (
            <Button icon={<PlugZap />} loading={busy === "test"} onClick={() => run("test", () => api<ConnectionDto>(`${url}/test`, { method: "POST", json: {} }), (n) => CONNECTION_STATUS_LABEL[n.status] ?? "נבדק")}>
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
          <div className="flex flex-wrap items-end gap-3 rounded-lg bg-warn-soft p-4">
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
            <div>
              <p className="mb-1.5 text-[12.5px] text-muted">פעולות שאומתו בניסוי חי מול השרת הזה (בלי זה אין סנכרון קטלוג):</p>
              <ul className="flex flex-wrap gap-1.5">
                {c.operations.map((o) => (
                  <li key={o.op}>
                    <Badge tone={o.verified ? "green" : "neutral"}>
                      {o.label}: {o.verified ? "אומת" : "לא אומת"}
                    </Badge>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        )}

        {c.configured && c.mode === "MOCK" && <MockControls url={`${url}/mock`} />}
      </div>
    </Panel>
  );
}

const formOf = (c: ConnectionDto) => ({ mode: c.configured ? c.mode : ((c.mockAllowed ? "MOCK" : "TEST") as ConnectionDto["mode"]), baseUrl: c.baseUrl, user: c.user, password: "", token: "", settings: c.settings });

interface MockViewData {
  faults: { op: string; kind: string; times: number }[];
  sales: { id: string; number: string; name: string; published: boolean; currency: string; lots: { id: string; itemIndex: string; title: string; price: string; images: number }[] }[];
}

const FAULTS = [
  { value: "saveAuctionLot|reject", label: "שמירת פריט נדחית" },
  { value: "uploadFileFromBinaryData|http500", label: "תקלת שרת בהעלאת תמונה" },
  { value: "saveAuctionLot|lost_response", label: "התשובה על שמירת פריט הולכת לאיבוד" },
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
        <Button size="sm" variant="danger" onClick={() => window.confirm("למחוק את כל תוכן הסימולטור?") && void send({ action: "reset" }, "הסימולטור אופס")}>
          איפוס הסימולטור
        </Button>
      </div>
    </details>
  );
}
