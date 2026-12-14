/* The real stages of a run, as shown to users (no invented percentages). Shared by the server and the screens. */

export interface StageProgress {
  stage: string;
  detail?: string | null;
  done?: number;
  total?: number;
  waitingUntil?: string | null;
}

export const STAGE_LABEL: Record<string, string> = {
  queued: "ממתין בתור",
  images: "מכין את התמונות",
  cutting: "ממתין לסיום חיתוך התמונות",
  understand: "מנתח תמונות",
  research: "מבצע מחקר",
  market: "בודק מכירות קודמות",
  compose: "כותב תוכן קטלוגי ובוחר תמונות",
  save: "שומר את התוצאות",
  design: "מכין חיתוכים ועיצוב",
  retry: "מנסה שוב לאחר שגיאה זמנית",
  quota: "ממתין למכסת הספק",
  done: "הסתיים",
  partial: "הסתיים עם מידע חלקי",
};

export function stageText(status: string, p: StageProgress | null | undefined): string {
  if (!p) return status === "QUEUED" ? STAGE_LABEL.queued! : status === "RUNNING" ? "בעיבוד" : "";
  // a queued run that has not started again shows why it waits
  if (status === "QUEUED" && p.stage !== "retry" && p.stage !== "quota" && p.stage !== "images" && p.stage !== "cutting") return STAGE_LABEL.queued!;
  let text = STAGE_LABEL[p.stage] ?? "בעיבוד";
  if (p.stage === "understand" && p.total) text += p.done ? ` (${p.done} מתוך ${p.total} כבר נבדקו)` : ` (${p.total})`;
  if (p.waitingUntil && p.stage !== "cutting") {
    const s = Math.max(0, Math.round((new Date(p.waitingUntil).getTime() - Date.now()) / 1000));
    if (s > 0) text += ` · ניסיון נוסף בעוד כ-${s < 90 ? `${s} שניות` : `${Math.round(s / 60)} דקות`}`;
  }
  return text;
}
