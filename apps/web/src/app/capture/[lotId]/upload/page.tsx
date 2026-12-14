import { notFound, redirect } from "next/navigation";
import { requirePageUser } from "@/server/auth/principal";
import { can } from "@/server/auth/permissions";
import { db } from "@/server/db";
import { loadCaptureContext } from "@/server/services/capture-context";
import { getLotForUser } from "@/server/services/lots";
import { memberCounts } from "@/server/services/lot-members";
import { listAssets } from "@/server/services/assets";
import { toAssetDto } from "@/server/services/asset-dto";
import { ObjectPhotos } from "@/components/capture/object-photos";

export const metadata = { title: "תמונות חפצים" };
export const dynamic = "force-dynamic";

export default async function ObjectPhotosPage({ params }: { params: Promise<{ lotId: string }> }) {
  const user = await requirePageUser("photo.capture");
  const { lotId } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(lotId)) notFound();
  if ((await memberCounts([lotId])).get(lotId)! > 1) redirect(`/lots/${lotId}`);
  const ctx = await loadCaptureContext(user.organizationId, lotId);
  if (!ctx) notFound();
  if (ctx.target === "lot" && !(await getLotForUser(user, lotId).catch(() => null))) notFound();
  const pref = await db.userPreference.findUnique({ where: { userId_key: { userId: user.userId, key: "capture" } } });
  const completeStatus = (pref?.value as { completeStatus?: string } | null)?.completeStatus === "PENDING_REVIEW" ? "PENDING_REVIEW" : "COMPLETED";
  const assets = await listAssets(user.organizationId, ctx.item.id);
  return (
    <ObjectPhotos
      key={lotId}
      userId={user.userId}
      target={{
        id: lotId,
        catalogId: ctx.target === "lot" ? ctx.catalog.id : lotId,
        catalogLabel: ctx.target === "lot" ? `${ctx.catalog.number} · ${ctx.catalog.name}` : null,
        itemId: ctx.item.id,
        number: ctx.item.inventoryNumber,
        title: ctx.lot.title,
        backHref: ctx.target === "item" ? `/inventory/${ctx.item.id}` : `/lots/${lotId}`,
      }}
      initialAssets={assets.map(toAssetDto)}
      completeStatus={completeStatus}
      perms={{
        organize: can(user.role, "photo.organize"),
        finish: can(user.role, "lot.status") && can(user.role, "label.print"),
        create: can(user.role, "inventory.create") && can(user.role, "lot.create"),
      }}
    />
  );
}
