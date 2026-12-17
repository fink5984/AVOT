"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Field, Input, Textarea } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";

export type TextLanguage = "he" | "en";

/** Hebrew / English: what the text area beside it shows. Every screen opens in Hebrew. */
export function LanguageSwitch({ value, onChange }: { value: TextLanguage; onChange: (v: TextLanguage) => void }) {
  return (
    <div role="radiogroup" aria-label="שפת התצוגה" className="inline-flex rounded-lg bg-stone p-0.5" data-testid="language-switch">
      {(["he", "en"] as const).map((v) => (
        <button
          key={v}
          type="button"
          role="radio"
          aria-checked={value === v}
          onClick={() => onChange(v)}
          className={cn("h-7 rounded-md px-3 text-[13px] transition-colors", value === v ? "bg-paper font-semibold text-ink shadow-card" : "text-muted hover:text-ink")}
        >
          {v === "he" ? "עברית" : "English"}
        </button>
      ))}
    </div>
  );
}

/** The English headline and description, saved by their own button. */
export function EnglishText({
  url,
  title,
  description,
  canEdit,
  onDirtyChange,
  onSaved,
}: {
  url: string;
  title: string;
  description: string;
  canEdit: boolean;
  /** unsaved English: the approval waits for it, like unsaved Hebrew */
  onDirtyChange?: (dirty: boolean) => void;
  onSaved?: (answer: { detailsVersion?: number; reviewStatus?: string }) => void;
}) {
  const router = useRouter();
  const toast = useToast();
  const [saved, setSaved] = useState({ title, description });
  const [value, setValue] = useState({ title, description });
  const [busy, setBusy] = useState(false);
  const dirty = value.title !== saved.title || value.description !== saved.description;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange]);

  // the page reads the server again by itself: what is being typed stays
  useEffect(() => {
    if (dirtyRef.current) return;
    setSaved({ title, description });
    setValue({ title, description });
  }, [title, description]);

  async function save() {
    setBusy(true);
    try {
      const answer = await api<{ title: string; description: string; detailsVersion?: number; reviewStatus?: string }>(url, { method: "PUT", json: value });
      const next = { title: answer.title, description: answer.description };
      setSaved(next);
      setValue(next);
      onSaved?.(answer);
      toast.success("הטקסט באנגלית נשמר");
      router.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4" data-testid="english-text">
      {!saved.title && !saved.description && <p className="text-[12.5px] text-muted">עדיין אין טקסט באנגלית.</p>}
      <Field label="כותרת באנגלית">
        {(p) => <Input {...p} dir="ltr" lang="en" className="text-[16px] font-semibold" value={value.title} readOnly={!canEdit} maxLength={500} onChange={(e) => setValue((v) => ({ ...v, title: e.target.value }))} />}
      </Field>
      <Field label="תיאור באנגלית">
        {(p) => <Textarea {...p} dir="ltr" lang="en" rows={10} value={value.description} readOnly={!canEdit} maxLength={20000} onChange={(e) => setValue((v) => ({ ...v, description: e.target.value }))} />}
      </Field>
      {dirty && canEdit && (
        <div className="flex gap-2">
          <Button variant="primary" loading={busy} onClick={save}>
            שמירה
          </Button>
          <Button variant="ghost" disabled={busy} onClick={() => setValue(saved)}>
            ביטול
          </Button>
        </div>
      )}
    </div>
  );
}
