"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox, Field, Input, Select, Textarea } from "@/components/ui/field";
import { Panel } from "@/components/ui/misc";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";
import { DESIGN_FAMILIES, DESIGN_POLICIES, PRICE_CHECK_MODELS, type DesignPolicy, type PipelineSettings } from "@/server/ai/pipeline-settings";
import type { ModelCapabilities } from "@/server/ai/capabilities";

/* The AI 2.0 engine: parallelism, quotas, budgets, market research, gallery and cover policy. Saved as a settings version. */

const FAMILY: Record<string, string> = { split: "חצוי", twotone: "דו-גוני", dark: "כהה", parchment: "קלף", minimal: "מינימליסטי" };
const POLICY: Record<DesignPolicy, string> = { all: "לכל הפריטים", special: "לפריטים מיוחדים", premium: "לפריטי פרימיום (ממצא מבוסס והערכה מ-500$)", manual: "בבחירה ידנית בלבד" };
const LANES: [keyof PipelineSettings["concurrency"], string][] = [["analysis", "ניתוחי ספרים במקביל"], ["interactive", "משבצות לתיקונים אינטראקטיביים"], ["image", "עיבוד תמונות"], ["render", "רינדור"], ["maintenance", "תחזוקה וייצוא"]];

export function PipelineSettingsPanel({ initial, capabilities, houses }: { initial: PipelineSettings; capabilities: ModelCapabilities; houses: { id: string; name: string }[] }) {
  const toast = useToast();
  const [s, setS] = useState(initial);
  const [saved, setSaved] = useState(initial);
  const [busy, setBusy] = useState(false);
  const dirty = JSON.stringify(s) !== JSON.stringify(saved);
  const set = <K extends keyof PipelineSettings>(k: K, v: Partial<PipelineSettings[K]>) => setS((x) => ({ ...x, [k]: { ...(x[k] as object), ...v } }));
  const num = (v: string, fallback: number) => (v.trim() === "" || !Number.isFinite(Number(v)) ? fallback : Number(v));
  const optional = (v: string) => (v.trim() === "" || !Number.isFinite(Number(v)) ? null : Number(v));

  const save = async () => {
    setBusy(true);
    try {
      const r = await api<{ version: number; screen: { effective: { pipeline: PipelineSettings } } }>("/api/ai/settings/pipeline", { method: "PUT", json: s });
      setS(r.screen.effective.pipeline);
      setSaved(r.screen.effective.pipeline);
      toast.success(`נשמרה גרסה ${r.version}. חל על הרצות חדשות.`);
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const number = (label: string, value: number | null, onChange: (v: string) => void, hint?: string) => (
    <Field label={label} hint={hint}>
      {(p) => <Input {...p} inputMode="decimal" dir="ltr" value={value ?? ""} onChange={(e) => onChange(e.target.value)} />}
    </Field>
  );

  return (
    <Panel
      title="מנוע AI 2.0"
      actions={
        <Button size="sm" variant="primary" loading={busy} disabled={!dirty} onClick={save}>
          שמירה
        </Button>
      }
    >
      <div className="space-y-5 px-5 py-4" data-testid="pipeline-settings">
        <Checkbox label="המנוע המלא פעיל (קטגוריות, הערכת שווי, גלריה, תקריבים ועיצוב). כבוי = ניתוח כמו לפני השדרוג" checked={s.enabled} onChange={(e) => setS({ ...s, enabled: e.target.checked })} />

        <Group title="מקביליות (בכל השרתים יחד)">
          {LANES.map(([k, label]) => (
            <div key={k}>{number(label, s.concurrency[k], (v) => set("concurrency", { [k]: num(v, s.concurrency[k]) }))}</div>
          ))}
        </Group>

        <Group title="מגבלות ספק ועלות">
          {number("בקשות מקבילות לספק", s.limits.maxConcurrentRequests, (v) => set("limits", { maxConcurrentRequests: num(v, 1) }))}
          {number("בקשות לדקה", s.limits.requestsPerMinute, (v) => set("limits", { requestsPerMinute: num(v, 1) }))}
          {number("טוקנים לדקה", s.limits.tokensPerMinute, (v) => set("limits", { tokensPerMinute: num(v, 1000) }))}
          {number("שמורות לתיקונים", s.limits.interactiveReserve, (v) => set("limits", { interactiveReserve: num(v, 0) }))}
          {number("חלק מהמכסה להשלמת ספרים ישנים (0-1)", s.limits.backfillShare, (v) => set("limits", { backfillShare: num(v, 0.25) }))}
          {number("תקרת עלות ליום ($)", s.limits.dailyCostUsd, (v) => set("limits", { dailyCostUsd: optional(v) }), "ריק = ללא תקרה")}
          {number("תקרת עלות להרצה ($)", s.limits.maxRunCostUsd, (v) => set("limits", { maxRunCostUsd: optional(v) }))}
          {number("קריאות מרבי להרצה", s.limits.maxRunCalls, (v) => set("limits", { maxRunCalls: num(v, 30) }))}
        </Group>

        <Group title="תקציב לבקשה" hint={`ריק = לפי המודל (${capabilities.known ? "" : "מודל לא מוכר: ערכים שמרניים. "}עד ${capabilities.maxImages} תמונות, פלט ${capabilities.maxOutputTokens.toLocaleString()}, קלט ${capabilities.maxInputTokens.toLocaleString()} טוקנים)`}>
          {number("תמונות בבקשה", s.budgets.maxImagesPerRequest, (v) => set("budgets", { maxImagesPerRequest: optional(v) }))}
          {number("MB לבקשה", s.budgets.maxRequestMb, (v) => set("budgets", { maxRequestMb: optional(v) }))}
          {number("טוקנים בקלט", s.budgets.maxInputTokens, (v) => set("budgets", { maxInputTokens: optional(v) }))}
          {number("טוקנים בפלט", s.budgets.maxOutputTokens, (v) => set("budgets", { maxOutputTokens: optional(v) }))}
        </Group>

        <Group title="מחקר מכירות והערכת שווי">
          <Checkbox label="חיפוש מכירות קודמות" checked={s.market.enabled} onChange={(e) => set("market", { enabled: e.target.checked })} />
          {number("חיפושים מרבי", s.market.maxSearches, (v) => set("market", { maxSearches: num(v, 5) }))}
          {number("פריטי השוואה מרבי", s.market.maxSources, (v) => set("market", { maxSources: num(v, 10) }))}
          <Field label="מטבע ההערכה">
            {(p) => (
              <Select {...p} value={s.market.currency} onChange={(e) => set("market", { currency: e.target.value as PipelineSettings["market"]["currency"] })}>
                {["USD", "ILS", "EUR", "GBP"].map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </Select>
            )}
          </Field>
        </Group>

        <Group title="הצעת מחיר פתיחה" hint="המודל שקורא את המכירות הקודמות ומציע מחיר, בנפרד מהמודל של ניתוח הספרים. חל כשספק ה-AI הוא Gemini.">
          <Field label="מודל לבדיקת המחיר" hint="gemini-3-flash-preview: זול, ואיתו נבדקו התוצאות (כ-4 סנט לספר). gemini-3.8-flash: יקר פי שניים וחצי בערך.">
            {(p) => (
              <Select {...p} value={s.pricing.model} onChange={(e) => set("pricing", { model: e.target.value })}>
                {[...new Set<string>([...PRICE_CHECK_MODELS, s.pricing.model])].map((m) => (
                  <option key={m}>{m}</option>
                ))}
              </Select>
            )}
          </Field>
        </Group>

        <Group title="גלריה לקטלוג">
          {number("יעד תמונות - מינימום", s.gallery.targetMin, (v) => set("gallery", { targetMin: num(v, 7) }))}
          {number("יעד תמונות - מקסימום", s.gallery.targetMax, (v) => set("gallery", { targetMax: num(v, 12) }), "לא מגבלה קשיחה: ממצאים ופגמים נכללים גם מעבר לו")}
          <Field label="הנחיות בחירה (לא חובה)" className="sm:col-span-2">
            {(p) => <Textarea {...p} rows={2} value={s.gallery.policy} onChange={(e) => set("gallery", { policy: e.target.value })} />}
          </Field>
        </Group>

        <Group title="עיצוב תמונת שער">
          <Checkbox label="יצירת עיצובים פעילה" checked={s.design.enabled} onChange={(e) => set("design", { enabled: e.target.checked })} />
          <Checkbox label="התאמה ורינדור אוטומטיים אחרי אישור" checked={s.design.autoFinalize} onChange={(e) => set("design", { autoFinalize: e.target.checked })} />
          <Field label="מדיניות">
            {(p) => (
              <Select {...p} value={s.design.policy} onChange={(e) => set("design", { policy: e.target.value as DesignPolicy })}>
                {DESIGN_POLICIES.map((k) => (
                  <option key={k} value={k}>
                    {POLICY[k]}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          {houses.map((h) => (
            <Field key={h.id} label={`מדיניות - ${h.name}`}>
              {(p) => (
                <Select
                  {...p}
                  value={s.design.houses[h.id] ?? ""}
                  onChange={(e) => {
                    const next = { ...s.design.houses };
                    if (e.target.value) next[h.id] = e.target.value as DesignPolicy;
                    else delete next[h.id];
                    set("design", { houses: next });
                  }}
                >
                  <option value="">כמו הכללית</option>
                  {DESIGN_POLICIES.map((k) => (
                    <option key={k} value={k}>
                      {POLICY[k]}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          ))}
          <Field label="שפה">
            {(p) => (
              <Select {...p} value={s.design.languages} onChange={(e) => set("design", { languages: e.target.value as "he" | "he_en" })}>
                <option value="he_en">עברית ואנגלית</option>
                <option value="he">עברית בלבד</option>
              </Select>
            )}
          </Field>
          <Field label="יחס התמונה">
            {(p) => (
              <Select {...p} value={s.design.profile} onChange={(e) => set("design", { profile: e.target.value as PipelineSettings["design"]["profile"] })}>
                <option value="bidspirit">קטלוג 5:3 (2000×1200)</option>
                <option value="wide">רחב 16:9</option>
                <option value="square">ריבוע</option>
              </Select>
            )}
          </Field>
          <fieldset className="sm:col-span-2">
            <legend className="text-[13px] font-medium text-ink-2">משפחות עיצוב מותרות</legend>
            <div className="flex flex-wrap gap-3">
              {DESIGN_FAMILIES.map((f) => (
                <Checkbox
                  key={f}
                  label={FAMILY[f]}
                  checked={s.design.families.includes(f)}
                  onChange={(e) => {
                    const next = e.target.checked ? [...s.design.families, f] : s.design.families.filter((x) => x !== f);
                    if (next.length) set("design", { families: next });
                  }}
                />
              ))}
            </div>
          </fieldset>
        </Group>

        <Group title="התאוששות משגיאות">
          <Checkbox label="ניסיון חוזר אוטומטי (המתנה בתור, ללא תפיסת משבצת)" checked={s.recovery.autoRetry} onChange={(e) => set("recovery", { autoRetry: e.target.checked })} />
          {number("שימוש בשלבים שהושלמו בהרצה שנכשלה (שעות)", s.recovery.reuseCheckpointsHours, (v) => set("recovery", { reuseCheckpointsHours: num(v, 48) }))}
        </Group>
      </div>
    </Panel>
  );
}

function Group({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <fieldset className="space-y-2">
      <legend className="text-[13.5px] font-semibold">{title}</legend>
      {hint && <p className="text-[12px] text-muted">{hint}</p>}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{children}</div>
    </fieldset>
  );
}
