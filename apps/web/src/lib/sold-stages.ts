/** where a sold lot stands - kept out of the client table so the (server) page can read it */
export const SOLD_STAGES = ["OPEN", "DONE", "READY", "AWAITING_RELEASE", "AWAITING_PICK", "PICKED", "PACKED", "SHIPPED", "DELIVERED"] as const;
