import { authenticateUser } from "@/server/auth/principal";
import { route } from "@/server/http";
import { json } from "@/server/http";
import { parcelLabelPng, parcelRecipient } from "@/server/services/printing";

/** A parcel sticker for a customer as a picture - no shipment is made or touched (the same drawing the label printer gets). */
export const GET = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const user = await authenticateUser(req, "label.print");
  const q = new URL(req.url).searchParams;
  if (q.get("format") === "json") return json({ recipient: await parcelRecipient(user, (await params).id) });
  const books = Math.min(99, Math.max(1, Number(q.get("books")) || 1));
  const png = await parcelLabelPng(user, (await params).id, { recipient: q.get("recipient")?.slice(0, 200), address: q.get("address")?.slice(0, 600), phone: q.get("phone")?.slice(0, 60), books, catalogId: /^[0-9a-f-]{36}$/i.test(q.get("catalogId") ?? "") ? q.get("catalogId")! : undefined });
  return new Response(new Uint8Array(png), { headers: { "content-type": "image/png", "cache-control": "no-store" } });
});
