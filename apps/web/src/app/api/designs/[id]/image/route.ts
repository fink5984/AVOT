import { authenticateUser } from "@/server/auth/principal";
import { route } from "@/server/http";
import { db } from "@/server/db";
import { notFound } from "@/server/errors";
import { assertHouse } from "@/server/auth/houses";
import { serveKey } from "@/server/services/asset-read";
import { designCopyKey } from "@/server/services/design-thumbs";
import { tryKey, wideCoverOf, widePreviewKey } from "@/server/services/designs";
import { log } from "@/server/log";

export const runtime = "nodejs";
type Ctx = { params: Promise<{ id: string }> };

/** Preview or final cover image of a design of the caller's organization (and house); ?size=screen for a light copy. */
export const GET = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "photo.download");
  const design = await db.itemDesign.findFirst({ where: { id: (await params).id, organizationId: user.organizationId }, include: { lot: { select: { catalog: { select: { auctionHouseId: true } } } } } });
  if (!design) throw notFound("העיצוב");
  if (design.lot) assertHouse(user, design.lot.catalog.auctionHouseId);
  const url = new URL(req.url);
  // ?variant=bidspirit: the wide picture that goes to Bidspirit
  const wantsWide = url.searchParams.get("variant") === "bidspirit";
  const kind = url.searchParams.get("kind");
  const lookId = url.searchParams.get("h") ?? "";
  if (kind === "try" && !/^[a-f0-9]{8,64}$/.test(lookId)) throw notFound("התמונה");
  const key = kind === "try" ? tryKey(design.organizationId, design.id, lookId, wantsWide) : wantsWide ? (url.searchParams.get("kind") === "preview" ? (design.previewKey ? widePreviewKey(design.previewKey) : null) : (await wideCoverOf(design))?.key) : url.searchParams.get("kind") === "final" ? design.finalKey : design.previewKey;
  if (!key) throw notFound("התמונה");
  if (kind !== "try" && url.searchParams.get("size") === "screen" && url.searchParams.get("download") !== "1") {
    // without a light copy the full image is still shown, only more slowly
    const light = await designCopyKey(key, "screen").catch((err) => void log.warn("design screen copy not made", { key, err }));
    if (light) return serveKey(light, "image/webp");
  }
  return serveKey(key, kind === "try" ? "image/webp" : "image/png", url.searchParams.get("download") === "1" ? `cover-${design.id.slice(0, 8)}.png` : undefined);
});
