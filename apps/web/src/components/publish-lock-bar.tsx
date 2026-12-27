"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Lock, LockOpen } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";

/** "הקטלוג פורסם": shown on a locked book / lot; a manager's email and password open it for half an hour. */
export function PublishLockBar({ lotId, open, until, bookLabel, sold }: { lotId: string; open: boolean; until: string | null; bookLabel?: string; sold?: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [form, setForm] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);

  async function unlock() {
    setBusy(true);
    try {
      await api(`/api/lots/${lotId}/unlock`, { method: "POST", json: { approval: { email, password } } });
      toast.success("הפריט נפתח לעריכה ל-30 דקות");
      setForm(false);
      router.refresh();
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setPassword("");
      setBusy(false);
    }
  }

  if (sold) {
    return (
      <div className="flex flex-wrap items-center gap-3 rounded-md border border-rule bg-stone-2 px-4 py-3 text-[13px] text-ink-2" role="status" data-testid="sold-lock">
        <Lock className="size-4" aria-hidden />
        <span className="font-medium">{`הפריט נמכר${bookLabel ? ` (${bookLabel})` : ""}: התוכן, הפרטים והמחיר נעולים לגמרי. אי אפשר לערוך אותם, גם לא באישור מנהל.`}</span>
      </div>
    );
  }
  return (
    <div className="space-y-2 rounded-md border border-warn/40 bg-warn-soft px-4 py-3 text-[13px] text-[#6b4105]" role="status" data-testid="publish-lock" data-open={open ? "1" : "0"}>
      <div className="flex flex-wrap items-center gap-3">
        {open ? <LockOpen className="size-4" aria-hidden /> : <Lock className="size-4" aria-hidden />}
        <span className="font-medium">
          {open
            ? `פתוח לעריכה עבורך עד ${new Date(until!).toLocaleTimeString("he-IL", { hour: "2-digit", minute: "2-digit" })}. הקטלוג פורסם, וכל שינוי נראה לקונים.`
            : `הקטלוג פורסם לציבור${bookLabel ? ` (${bookLabel})` : ""}: התוכן והמחיר נעולים.`}
        </span>
        {!open && !form && (
          <Button size="sm" onClick={() => setForm(true)}>
            פתיחה לעריכה באישור מנהל
          </Button>
        )}
      </div>
      {form && !open && (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void unlock();
          }}
        >
          <Input dir="ltr" type="email" autoComplete="off" className="w-56" placeholder="אימייל של מנהל" aria-label="אימייל של מנהל" value={email} onChange={(e) => setEmail(e.target.value)} required />
          <Input dir="ltr" type="password" autoComplete="new-password" className="w-44" placeholder="סיסמה" aria-label="סיסמת מנהל" value={password} onChange={(e) => setPassword(e.target.value)} required />
          <Button type="submit" variant="primary" size="sm" loading={busy}>
            אישור
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setForm(false)}>
            ביטול
          </Button>
        </form>
      )}
    </div>
  );
}
