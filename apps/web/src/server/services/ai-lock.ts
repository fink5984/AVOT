import "server-only";
import { db } from "../db";
import { AppError } from "../errors";
import { AI_TEXT_LOCK_MESSAGE, isAiBusy } from "@/lib/ai-lock";

/*
 * While an AI run works on a book nobody types into its catalog headline or description: the run would either write over
 * the typing or set its own result aside as a proposal. Checked for what a PERSON sends (the API routes); the run itself
 * writes through the services.
 */
export async function assertCatalogTextNotUnderAi(organizationId: string, itemId: string, typed: { catalogHeadline?: string | null; catalogDescription?: string | null }) {
  if (typed.catalogHeadline === undefined && typed.catalogDescription === undefined) return;
  const item = await db.inventoryItem.findFirst({ where: { id: itemId, organizationId }, select: { aiStatus: true, catalogHeadline: true, catalogDescription: true } });
  if (!item || !isAiBusy(item.aiStatus)) return;
  const changed = (["catalogHeadline", "catalogDescription"] as const).some((f) => typed[f] !== undefined && (typed[f] ?? "") !== (item[f] ?? ""));
  if (changed) throw new AppError("CONFLICT", AI_TEXT_LOCK_MESSAGE, { code: "AI_ACTIVE" });
}

/** The same for the text typed on the lot of one book (a combined lot's shared text is its own). */
export async function assertLotTextNotUnderAi(organizationId: string, lotId: string, typed: { shortDescription?: string | null; description?: string | null }) {
  if (typed.shortDescription === undefined && typed.description === undefined) return;
  const lot = await db.lot.findFirst({ where: { id: lotId, organizationId }, select: { shortDescription: true, description: true, members: { where: { removedAt: null }, select: { item: { select: { aiStatus: true } } } } } });
  if (!lot || lot.members.length !== 1 || !isAiBusy(lot.members[0]!.item.aiStatus)) return;
  const changed = (["shortDescription", "description"] as const).some((f) => typed[f] !== undefined && (typed[f] ?? "") !== (lot[f] ?? ""));
  if (changed) throw new AppError("CONFLICT", AI_TEXT_LOCK_MESSAGE, { code: "AI_ACTIVE" });
}
