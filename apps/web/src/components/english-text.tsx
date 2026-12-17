"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/field";
import { RichTextEditor } from "@/components/ui/rich-text";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { plainText, sameSegments, segmentsFor, type Segment } from "@/lib/rich-text";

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

type Value = { title: string; segs: Segment[] };
const toValue = (title: string, description: string, format: Segment[] | null): Value => ({ title, segs: segmentsFor(description, format) });
const same = (a: Value, b: Value) => a.title === b.title && sameSegments(a.segs, b.segs);

/** The English headline and description, saved by their own button. */
export function EnglishText({
  url,
  title,
  description,
  format,
  canEdit,
  onDirtyChange,
  onSaved,
}: {
  url: string;
  title: string;
  description: string;
  /** bold / underline of the description */
  format: Segment[] | null;
  canEdit: boolean;
  /** unsaved English: the approval waits for it, like unsaved Hebrew */
  onDirtyChange?: (dirty: boolean) => void;
  onSaved?: (answer: { detailsVersion?: number; reviewStatus?: string }) => void;
}) {
  const router = useRouter();
  const toast = useToast();
  const [saved, setSaved] = useState(() => toValue(title, description, format));
  const [value, setValue] = useState(saved);
  const [busy, setBusy] = useState(false);
  const dirty = !same(value, saved);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange]);

  // the page reads the server again by itself: what is being typed stays
  const stamp = JSON.stringify([title, description, format]);
  useEffect(() => {
    if (dirtyRef.current) return;
    const next = toValue(title, description, format);
    setSaved(next);
    setValue(next);
    // the three are compared by content: the parent hands a new array on every render
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stamp]);

  async function save() {
    setBusy(true);
    try {
      const answer = await api<{ title: string; description: string; format: Segment[] | null; detailsVersion?: number; reviewStatus?: string }>(url, {
        method: "PUT",
        json: { title: value.title, description: plainText(value.segs), format: value.segs },
      });
      const next = toValue(answer.title, answer.description, answer.format);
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
      {!saved.title && !plainText(saved.segs) && <p className="text-[12.5px] text-muted">עדיין אין טקסט באנגלית.</p>}
      <Field label="כותרת באנגלית">
        {(p) => <Input {...p} dir="ltr" lang="en" className="text-[16px] font-semibold" value={value.title} readOnly={!canEdit} maxLength={500} onChange={(e) => setValue((v) => ({ ...v, title: e.target.value }))} />}
      </Field>
      <Field label="תיאור באנגלית">
        {(p) => <RichTextEditor {...p} dir="ltr" colors={false} aria-label="תיאור באנגלית" rows={10} maxLength={20000} value={value.segs} onChange={(segs) => setValue((v) => ({ ...v, segs }))} disabled={!canEdit} />}
      </Field>
      {dirty && canEdit && (
        <div className="flex gap-2">
          <Button variant="primary" loading={busy} onClick={save}>
            שמירה
          </Button>
          <Button variant="ghost" disabled={busy} onClick={() => setValue({ ...saved, segs: [...saved.segs] })}>
            ביטול
          </Button>
        </div>
      )}
    </div>
  );
}
