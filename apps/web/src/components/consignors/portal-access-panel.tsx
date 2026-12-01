"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Copy, KeyRound, Link2, Power, PowerOff, UserPlus, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/field";
import { Panel } from "@/components/ui/misc";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";
import { fmt } from "@/i18n";
import type { PortalAccessDto } from "@/server/services/consignor-access";

/*
 * "גישה לפורטל המפקיד": the consignor's portal accounts and pending invitations. No mail service is configured, so every
 * link (invitation / new password) is shown once to be copied and sent by hand. No password is ever shown or sent.
 */
export function PortalAccessPanel({ consignorId, consignorName, archived, access }: { consignorId: string; consignorName: string; archived: boolean; access: PortalAccessDto }) {
  const router = useRouter();
  const toast = useToast();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState(consignorName);
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [link, setLink] = useState<{ url: string; label: string } | null>(null);
  const base = `/api/consignors/${consignorId}/portal-access`;

  async function run<T>(key: string, fn: () => Promise<T>, done: string, after?: (r: T) => void) {
    setBusy(key);
    try {
      const r = await fn();
      toast.success(done);
      after?.(r);
      router.refresh();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  async function copy(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      toast.success("הקישור הועתק");
    } catch {
      toast.error("ההעתקה נכשלה. סמנו את הקישור והעתיקו ידנית.");
    }
  }

  return (
    <Panel
      title="גישה לפורטל המפקיד"
      actions={
        !archived && !adding ? (
          <Button size="sm" icon={<UserPlus />} onClick={() => setAdding(true)}>
            משתמש חדש למפקיד
          </Button>
        ) : undefined
      }
    >
      <div className="space-y-4 px-5 py-4 text-[13px]" data-testid="portal-access">
        <p className="text-muted">
          המפקיד נכנס לפורטל נפרד, רואה רק את הספרים שלו ומציע תיקונים לכותרת ולתיאור. התיקונים נכנסים לנוסח הרשמי רק אחרי אישור ב„עדכוני מפקידים״. אפשר כמה משתמשים לאותו מפקיד (למשל המפקיד ועוזר).
        </p>

        {link && (
          <div className="space-y-2 rounded-md border border-green/40 bg-green-soft px-3 py-3" role="status">
            <div className="font-medium text-green-2">{link.label}</div>
            <div className="flex items-center gap-2">
              <Input readOnly value={link.url} dir="ltr" className="font-mono text-[12px]" aria-label="הקישור לשליחה" onFocus={(e) => e.currentTarget.select()} data-testid="portal-link" />
              <Button size="sm" icon={<Copy />} onClick={() => void copy(link.url)}>
                העתקה
              </Button>
              <button type="button" className="text-muted hover:text-ink" aria-label="סגירה" onClick={() => setLink(null)}>
                <X className="size-4" />
              </button>
            </div>
            <p className="text-[12px] text-green-2">שלחו את הקישור למפקיד (וואטסאפ, אימייל). הקישור מוצג עכשיו בלבד ואינו נשמר במערכת.</p>
          </div>
        )}

        {adding && (
          <form
            className="grid gap-3 rounded-md bg-stone-2 p-3 sm:grid-cols-[1fr_1fr_auto]"
            onSubmit={(e) => {
              e.preventDefault();
              void run("add", () => api<{ url: string; expiresInDays: number }>(base, { method: "POST", json: { name, email } }), "נוצר קישור הזמנה", (r) => {
                setLink({ url: r.url, label: `קישור הזמנה ל${name} (בתוקף ${r.expiresInDays} ימים)` });
                setAdding(false);
                setEmail("");
              });
            }}
          >
            <Field label="שם">{(p) => <Input {...p} value={name} onChange={(e) => setName(e.target.value)} required maxLength={100} />}</Field>
            <Field label="אימייל (שם המשתמש לכניסה)">{(p) => <Input {...p} type="email" dir="ltr" value={email} onChange={(e) => setEmail(e.target.value)} required maxLength={200} />}</Field>
            <div className="flex items-end gap-2">
              <Button type="submit" variant="primary" loading={busy === "add"}>
                יצירת קישור הזמנה
              </Button>
              <Button onClick={() => setAdding(false)}>ביטול</Button>
            </div>
          </form>
        )}

        {access.selfManaged && (
          <div className="rounded-md border border-rule bg-stone-2 px-3 py-3" data-testid="self-managed">
            <label className="flex cursor-pointer items-start gap-3">
              <input
                type="checkbox"
                className="mt-0.5 size-4 accent-[var(--color-ink)]"
                checked={access.selfManaged.enabled}
                disabled={!!busy}
                data-testid="self-managed-toggle"
                onChange={(e) => {
                  const enabled = e.target.checked;
                  const open = access.selfManaged!.openRequests;
                  if (enabled && !window.confirm(`להפעיל ניהול עצמאי של התוכן הקטלוגי לכל ספרי ${consignorName}?\nמעכשיו רק המפקיד ואדמין המערכת יוכלו לערוך את הכותרת והתיאור, והמפקיד יאשר אותם בעצמו.${open ? `\nיש ${open} בקשות פתוחות של המפקיד: הן ימשיכו להיות מטופלות על ידי אדמין בלבד.` : ""}`)) return;
                  if (!enabled && !window.confirm("לכבות את הניהול העצמאי? הטיפול בתוכן יחזור לתהליך הרגיל: המפקיד ישלח שינויים לאישור צוות אבות.")) return;
                  void run("self", () => api(`/api/consignors/${consignorId}/self-managed`, { method: "POST", json: { enabled } }), enabled ? "הניהול העצמאי הופעל" : "הניהול העצמאי כובה");
                }}
              />
              <span className="min-w-0">
                <span className="block font-medium text-ink">ניהול עצמאי של תוכן קטלוגי</span>
                <span className="mt-0.5 block text-[12.5px] text-muted">רק המפקיד ואדמין המערכת רשאים לערוך את הכותרת והתיאור הקטלוגיים של ספרי המפקיד. המפקיד רשאי לאשר את התוכן באופן עצמאי, ללא אישור נוסף של צוות אבות.</span>
                {access.selfManaged.changedAt && (
                  <span className="mt-1 block text-[12px] text-faint">
                    {access.selfManaged.enabled ? "הופעל" : "כובה"} {fmt.dateTime(new Date(access.selfManaged.changedAt))}
                    {access.selfManaged.changedByName ? ` על ידי ${access.selfManaged.changedByName}` : ""}
                  </span>
                )}
                {access.selfManaged.enabled && access.selfManaged.openRequests > 0 && (
                  <span className="mt-1 block text-[12px] text-warn">{access.selfManaged.openRequests} בקשות פתוחות של המפקיד ממתינות לטיפול אדמין.</span>
                )}
              </span>
            </label>
          </div>
        )}

        {access.users.length === 0 && access.invites.length === 0 ? (
          <p className="text-faint">{archived ? "המפקיד בארכיון: אי אפשר לתת לו גישה חדשה." : "עדיין אין למפקיד גישה לפורטל."}</p>
        ) : (
          <ul className="divide-y divide-rule rounded-md border border-rule">
            {access.users.map((u) => (
              <li key={u.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2.5" data-testid="portal-user">
                <div className="min-w-0 flex-1">
                  <div className="font-medium">
                    {u.name} <bdi className="text-[12px] font-normal text-muted">{u.email}</bdi>
                  </div>
                  <div className="text-[12px] text-muted">
                    החשבון הופעל {fmt.date(new Date(u.createdAt))} · כניסה אחרונה: {u.lastActiveAt ? fmt.dateTime(new Date(u.lastActiveAt)) : "טרם נכנס"}
                  </div>
                </div>
                {u.status === "ACTIVE" ? <Badge tone="green">פעיל</Badge> : <Badge tone="danger">מושבת</Badge>}
                {u.status === "ACTIVE" ? (
                  <>
                    <Button
                      size="sm"
                      icon={<KeyRound />}
                      loading={busy === `reset-${u.id}`}
                      disabled={!!busy}
                      onClick={() => {
                        if (!window.confirm(`לאפס את הגישה של ${u.name}? הוא ינותק מכל המכשירים ויקבל קישור לבחירת סיסמה חדשה.`)) return;
                        void run(`reset-${u.id}`, () => api<{ url: string; expiresInHours: number }>(`${base}/users/${u.id}`, { method: "POST", json: { action: "reset" } }), "הגישה אופסה", (r) =>
                          setLink({ url: r.url, label: `קישור לבחירת סיסמה חדשה ל${u.name} (בתוקף ${r.expiresInHours} שעות)` }),
                        );
                      }}
                    >
                      איפוס גישה
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      icon={<PowerOff />}
                      disabled={!!busy}
                      onClick={() => {
                        if (!window.confirm(`להשבית את הגישה של ${u.name}? הוא ינותק מיד. ההיסטוריה והבקשות שלו נשמרות.`)) return;
                        void run(`off-${u.id}`, () => api(`${base}/users/${u.id}`, { method: "POST", json: { action: "disable" } }), "הגישה הושבתה");
                      }}
                    >
                      השבתה
                    </Button>
                  </>
                ) : (
                  <Button size="sm" icon={<Power />} disabled={!!busy || archived} onClick={() => void run(`on-${u.id}`, () => api(`${base}/users/${u.id}`, { method: "POST", json: { action: "enable" } }), "הגישה הופעלה מחדש")}>
                    הפעלה מחדש
                  </Button>
                )}
              </li>
            ))}
            {access.invites.map((i) => (
              <li key={i.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2.5" data-testid="portal-invite">
                <div className="min-w-0 flex-1">
                  <div className="font-medium">
                    {i.name} <bdi className="text-[12px] font-normal text-muted">{i.email}</bdi>
                  </div>
                  <div className="text-[12px] text-muted">
                    הוזמן {fmt.date(new Date(i.createdAt))} · {i.expired ? "פג תוקף הקישור" : `הקישור בתוקף עד ${fmt.date(new Date(i.expiresAt))}`}
                  </div>
                </div>
                <Badge tone={i.expired ? "neutral" : "warn"}>{i.expired ? "פג תוקף" : "טרם הופעל"}</Badge>
                <Button
                  size="sm"
                  icon={<Link2 />}
                  loading={busy === `renew-${i.id}`}
                  disabled={!!busy || archived}
                  onClick={() =>
                    void run(`renew-${i.id}`, () => api<{ url: string; expiresInDays: number }>(`${base}/invites/${i.id}`, { method: "POST", json: { action: "renew" } }), "נוצר קישור חדש", (r) =>
                      setLink({ url: r.url, label: `קישור הזמנה חדש ל${i.name} (הקודם בוטל)` }),
                    )
                  }
                >
                  קישור חדש
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<X />}
                  disabled={!!busy}
                  onClick={() => {
                    if (!window.confirm(`לבטל את ההזמנה של ${i.name}?`)) return;
                    void run(`revoke-${i.id}`, () => api(`${base}/invites/${i.id}`, { method: "POST", json: { action: "revoke" } }), "ההזמנה בוטלה");
                  }}
                >
                  ביטול הזמנה
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Panel>
  );
}
