import { authenticateUser } from "@/server/auth/principal";
import { route } from "@/server/http";
import { objectMask } from "@/server/services/object-processing";

export const runtime = "nodejs";

/** The model's mask of an object photo (grey PNG), for the correction editor. 404 until it was computed. */
export const GET = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const user = await authenticateUser(req, "photo.organize");
  const { id } = await params;
  const png = await objectMask(user.organizationId, id);
  return new Response(new Uint8Array(png), { headers: { "content-type": "image/png", "cache-control": "private, no-store" } });
});
