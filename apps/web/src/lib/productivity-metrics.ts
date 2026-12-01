/*
 * "תפוקת עובדים": the measurements and their meaning. Shared by the server (which computes them from the activity log, the
 * version history, the status events, the capture data and the warehouse data) and the screen (labels, which role sees
 * which). One place, so the table, the export and the drill-down always speak of the same thing.
 *
 * Operations and books are always apart: a book saved by autosave twenty times is TWENTY operations and ONE book. An
 * automatic AI action is never a person's edit, an action of a consignor is never an employee's, and nothing here
 * estimates working hours from the gaps between events.
 */

export type MetricId =
  | "received"
  | "photographed"
  | "photos"
  | "photo_finished"
  | "edited"
  | "reviewed"
  | "approved"
  | "consignor_fixes"
  | "notes"
  | "stored"
  | "transferred"
  | "picked"
  | "packed_shipped";

export interface MetricDef {
  id: MetricId;
  label: string;
  /** what exactly is counted (the tooltip) */
  hint: string;
  /** "books" = the headline number is distinct books and operations are secondary; "photos" = the number is photos */
  headline: "books" | "photos";
  /** the unit of an operation */
  opLabel: string;
  /** the roles for which this is a normal part of the work (others see it only when they did it) */
  roles: ("ADMIN" | "EDITOR" | "PHOTOGRAPHER" | "WAREHOUSE" | "VIEWER")[];
}

export const METRICS: MetricDef[] = [
  { id: "received", label: "ספרים שקלט", hint: "קליטת ספר למלאי", headline: "books", opLabel: "קליטות", roles: ["ADMIN", "EDITOR", "PHOTOGRAPHER"] },
  { id: "photographed", label: "ספרים שצילם", hint: "ספרים שצולמה בהם לפחות תמונה אחת", headline: "books", opLabel: "תמונות", roles: ["PHOTOGRAPHER", "ADMIN"] },
  { id: "photos", label: "תמונות שצילם", hint: "תמונות שנקלטו על שמו (כולל כאלה שנמחקו אחר כך: מסומן בנפרד)", headline: "photos", opLabel: "תמונות", roles: ["PHOTOGRAPHER", "ADMIN"] },
  { id: "photo_finished", label: "ספרים שסיים לצלם", hint: "סימון השלמת צילום ספר", headline: "books", opLabel: "סימונים", roles: ["PHOTOGRAPHER", "ADMIN"] },
  { id: "edited", label: "ספרים שערך", hint: "עריכה ידנית של פרטי ספר. שמירות אוטומטיות רצופות נספרות כפעולות נפרדות אך כספר אחד. שחזור גרסה ופעולת AI אינם עריכה", headline: "books", opLabel: "שמירות", roles: ["EDITOR", "ADMIN"] },
  { id: "reviewed", label: "ספרים שבדק", hint: "פתיחת בדיקה אנושית במפורש (לא התחלה אוטומטית בעקבות עריכה)", headline: "books", opLabel: "פתיחות בדיקה", roles: ["EDITOR", "ADMIN"] },
  { id: "approved", label: "ספרים שאישר סופית", hint: "אישור סופי של פרטי ספר. אישור ראשון של הספר מופרד מאישורים חוזרים", headline: "books", opLabel: "אישורים", roles: ["EDITOR", "ADMIN"] },
  { id: "consignor_fixes", label: "תיקוני מפקידים שטיפל בהם", hint: "החלטה בתיקון שמפקיד שלח: אישור, אישור חלקי או דחייה", headline: "books", opLabel: "החלטות", roles: ["EDITOR", "ADMIN"] },
  { id: "notes", label: "הערות בדיקה שטיפל בהן", hint: "סימון הערה לבדיקה כנבדקה ואומתה או כנבדקה ולא אומתה", headline: "books", opLabel: "טיפולים", roles: ["EDITOR", "ADMIN"] },
  { id: "stored", label: "הכנסות למחסן", hint: "הכנסת ספר למדף", headline: "books", opLabel: "הכנסות", roles: ["WAREHOUSE", "ADMIN"] },
  { id: "transferred", label: "העברות במחסן", hint: "העברת ספר ממדף למדף, או תיקון מיקום", headline: "books", opLabel: "העברות", roles: ["WAREHOUSE", "ADMIN"] },
  { id: "picked", label: "ספרים שליקט", hint: "סימון ספר כמולקט", headline: "books", opLabel: "ליקוטים", roles: ["WAREHOUSE", "ADMIN"] },
  { id: "packed_shipped", label: "ספרים שארז או שלח", hint: "אריזה או הוצאה למשלוח", headline: "books", opLabel: "פעולות", roles: ["WAREHOUSE", "ADMIN"] },
];

export const metricDef = (id: string) => METRICS.find((m) => m.id === id);

export const ROLE_LABEL: Record<string, string> = { ADMIN: "אדמין", EDITOR: "עורך", PHOTOGRAPHER: "צלם", WAREHOUSE: "עובד מחסן", VIEWER: "צופה", CONSIGNOR: "מפקיד" };

export type Preset = "today" | "week" | "month" | "custom";
export const PRESET_LABEL: Record<Preset, string> = { today: "היום", week: "השבוע", month: "החודש", custom: "טווח מותאם" };
