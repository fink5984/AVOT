/* The catalog headline and description are locked while an AI run works on the book (screen and server alike). */
export const AI_TEXT_LOCK_MESSAGE = "ה-AI עובד על הספר: הכותרת והתיאור נעולים עד שיסתיים";
export const isAiBusy = (status: string | null | undefined) => status === "QUEUED" || status === "RUNNING";
