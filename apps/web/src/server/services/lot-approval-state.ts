import "server-only";
import { createHash } from "node:crypto";

/*
 * The approval of a combined lot's own details. It is held as a hash of what was approved (the lot's title, description
 * and set of books): any later change of one of them ends the approval by itself, whichever way the change was made.
 */

type ApprovedText = { title: string; description: string | null; compositionVersion: number };

export const lotTextHash = (lot: ApprovedText) => createHash("sha256").update(JSON.stringify([lot.title, lot.description ?? "", lot.compositionVersion])).digest("hex");

export const isLotTextApproved = (lot: ApprovedText & { textApprovedHash: string | null }) => !!lot.textApprovedHash && lot.textApprovedHash === lotTextHash(lot);
