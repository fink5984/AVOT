/* Hebrew wording of the synchronization states, shared by the server and the screens. */

export type LotSyncState = "NOT_UPLOADED" | "WAITING_APPROVAL" | "READY" | "SYNCING" | "SYNCED" | "CHANGED" | "ERROR" | "CONFLICT";

export const LOT_STATE_LABEL: Record<LotSyncState, string> = {
  NOT_UPLOADED: "טרם הועלה",
  WAITING_APPROVAL: "ממתין לאישור",
  READY: "מוכן לסנכרון",
  SYNCING: "מסנכרן",
  SYNCED: "מסונכרן",
  CHANGED: "יש שינויים שלא סונכרנו",
  ERROR: "שגיאה",
  CONFLICT: "נדרשת בדיקת התנגשות",
};

export const LOT_STATE_TONE: Record<LotSyncState, "neutral" | "green" | "accent" | "warn" | "danger" | "info"> = {
  NOT_UPLOADED: "neutral",
  WAITING_APPROVAL: "warn",
  READY: "info",
  SYNCING: "info",
  SYNCED: "green",
  CHANGED: "accent",
  ERROR: "danger",
  CONFLICT: "danger",
};

export const RUN_STATUS_LABEL: Record<string, string> = {
  QUEUED: "ממתין בתור",
  RUNNING: "מסנכרן",
  NEEDS_ATTENTION: "ממתין לטיפול",
  SUCCEEDED: "הושלם ואומת",
  PARTIAL: "הושלם חלקית",
  FAILED: "נכשל",
  CANCELLED: "בוטל",
};

export const RUN_KIND_LABEL: Record<string, string> = { INITIAL: "העלאה ראשונה", CHANGES: "עדכון שינויים", LOTS: "עדכון לוט", RETRY: "ניסיון חוזר", AUTO: "סנכרון אוטומטי" };

export const ITEM_STATUS_LABEL: Record<string, string> = { PENDING: "בתור", RUNNING: "בטיפול", DONE: "הושלם", NOOP: "ללא שינוי", FAILED: "נכשל", CONFLICT: "התנגשות" };

export const CONNECTION_STATUS_LABEL: Record<string, string> = {
  NOT_TESTED: "לא נבדק",
  OK: "מחובר",
  AUTH_FAILED: "ההתחברות נכשלה",
  MFA_REQUIRED: "נדרש קוד אימות",
  STALE_CLIENT: "נדרש עדכון גרסה",
  ERROR: "תקלה",
};
