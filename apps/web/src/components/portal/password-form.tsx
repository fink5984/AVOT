"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";

/** "שינוי סיסמה": the current password is required; the account's other devices are signed out. */
export function PortalPasswordForm() {
  const toast = useToast();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="card space-y-4 px-5 py-4"
      onSubmit={async (e) => {
        e.preventDefault();
        if (next !== again) {
          toast.error("שתי הסיסמאות החדשות אינן זהות");
          return;
        }
        setBusy(true);
        try {
          await api("/api/portal/password", { method: "POST", json: { current, next } });
          toast.success("הסיסמה עודכנה. מכשירים אחרים נותקו.");
          setCurrent("");
          setNext("");
          setAgain("");
        } catch (err) {
          toast.error(errorMessage(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <h2 className="text-[15px] font-semibold">שינוי סיסמה</h2>
      <Field label="הסיסמה הנוכחית">{(p) => <Input {...p} type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required />}</Field>
      <Field label="סיסמה חדשה" hint="לפחות 10 תווים">{(p) => <Input {...p} type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} required />}</Field>
      <Field label="הסיסמה החדשה שוב">{(p) => <Input {...p} type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} required />}</Field>
      <Button type="submit" variant="primary" loading={busy}>
        עדכון הסיסמה
      </Button>
    </form>
  );
}
