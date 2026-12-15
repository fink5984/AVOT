/**
 * Manual "new customer" is off while there is no two-way sync with Bidspirit (customers are pulled from there).
 * Turn it on here when the sync is understood. Customers made by a sale-file import are not affected.
 */
export const MANUAL_CUSTOMER_CREATE = false;

/** Bidspirit's approval state of a registered user, in words, and the colour of its badge */
export const BS_APPROVAL: Record<string, { label: string; tone: "green" | "warn" | "danger" | "info" }> = {
  APPROVED: { label: "מאושר בביטספיריט", tone: "green" },
  PENDING: { label: "ממתין לאישור בביטספיריט", tone: "warn" },
  REJECTED: { label: "נדחה בביטספיריט", tone: "danger" },
};
export const bsApproval = (state: string) => BS_APPROVAL[state] ?? { label: `ביטספיריט: ${state}`, tone: "info" as const };

/**
 * Customers are read-only while there is no two-way sync with Bidspirit: no edit of a customer's details and no merge.
 * Turn on when the sync is understood. (Payments and purchases are not customer details and are not affected.)
 */
export const CUSTOMER_EDIT = false;
