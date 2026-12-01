import type { TaskArea } from "@/server/services/tasks";

/** Wording shared by the task center's screen (kept out of the server-only service so the browser can import it). */
export const AREA_LABEL: Record<TaskArea, string> = { photo: "צילום", ai: "ניתוח AI", edit: "עריכה ובדיקה", consignor: "מפקידים", warehouse: "מחסן ומשלוח" };

/** "3 ימים", "5 שע׳", "20 דק׳" - how long it has waited; "—" when the start is not known */
export function waitingText(hours: number | null) {
  if (hours === null) return "—";
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} דק׳`;
  if (hours < 48) return `${Math.round(hours)} שע׳`;
  return `${Math.round(hours / 24)} ימים`;
}
