import "server-only";
import { createHash } from "node:crypto";
import { hasFormatting, readTextFormat } from "@/lib/rich-text";

/*
 * The approval of a combined lot's own details. It is held as a hash of what was approved (the lot's title, description
 * and set of books): any later change of one of them ends the approval by itself, whichever way the change was made.
 */

type ApprovedText = { title: string; description: string | null; compositionVersion: number; textFormat?: unknown };

/** the description's bold / underline / colour is part of what is approved - but only when there is any (an approval made before formatting existed stays valid) */
export const lotTextHash = (lot: ApprovedText) => {
  const fmt = readTextFormat(lot.textFormat).description;
  const parts: unknown[] = [lot.title, lot.description ?? "", lot.compositionVersion];
  if (fmt && hasFormatting(fmt)) parts.push(fmt);
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
};

export const isLotTextApproved = (lot: ApprovedText & { textApprovedHash: string | null }) => !!lot.textApprovedHash && lot.textApprovedHash === lotTextHash(lot);
