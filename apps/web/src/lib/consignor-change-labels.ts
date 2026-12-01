/** Hebrew labels of the consignor portal / "שינויי המפקיד" (shared by server pages and client components). */

export type ChangeStatus = "SUBMITTED" | "IN_REVIEW" | "APPROVED" | "PARTIALLY_APPROVED" | "REJECTED" | "CANCELLED";

/** as the editors see it */
export const CHANGE_STATUS_LABEL: Record<ChangeStatus, string> = {
  SUBMITTED: "ממתין לבדיקה",
  IN_REVIEW: "בטיפול",
  APPROVED: "אושר",
  PARTIALLY_APPROVED: "אושר חלקית",
  REJECTED: "נדחה",
  CANCELLED: "בוטל על ידי המפקיד",
};

/** as the consignor sees it */
export const PORTAL_STATUS_LABEL: Record<ChangeStatus, string> = {
  SUBMITTED: "נשלח לאישור",
  IN_REVIEW: "בבדיקה",
  APPROVED: "השינויים אושרו",
  PARTIALLY_APPROVED: "חלק מהשינויים אושרו",
  REJECTED: "השינויים לא אושרו",
  CANCELLED: "השליחה בוטלה",
};

export const CHANGE_STATUS_TONE: Record<ChangeStatus, "neutral" | "green" | "accent" | "warn" | "danger" | "info"> = {
  SUBMITTED: "accent",
  IN_REVIEW: "info",
  APPROVED: "green",
  PARTIALLY_APPROVED: "green",
  REJECTED: "danger",
  CANCELLED: "neutral",
};

export const FIELD_LABEL: Record<string, string> = { headline: "כותרת קטלוגית", description: "תיאור קטלוגי" };
export const FIELD_DECISION_LABEL: Record<string, string> = { approved: "אושר", edited: "אושר בתיקון העורך", rejected: "נדחה" };

export const EVENT_LABEL: Record<string, string> = {
  SUBMITTED: "נשלח לאישור",
  CANCELLED: "בוטל על ידי המפקיד",
  REVIEW_STARTED: "התחיל טיפול",
  APPROVED: "אושר",
  PARTIALLY_APPROVED: "אושר חלקית",
  REJECTED: "נדחה",
};
