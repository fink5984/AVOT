import { authenticateUser } from "@/server/auth/principal";
import { route } from "@/server/http";
import { shipmentLabelPng } from "@/server/services/printing";

/** The parcel sticker of the shipment as a picture (the same drawing the label printer gets). */
export const GET = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const user = await authenticateUser(req, "label.print");
  const q = new URL(req.url).searchParams;
  const edit = { recipient: q.get("recipient") ?? undefined, address: q.get("address") ?? undefined, phone: q.get("phone") ?? undefined };
  const png = await shipmentLabelPng(user, (await params).id, { recipient: edit.recipient?.slice(0, 200), address: edit.address?.slice(0, 600), phone: edit.phone?.slice(0, 60) });
  return new Response(new Uint8Array(png), { headers: { "content-type": "image/png", "cache-control": "no-store" } });
});
