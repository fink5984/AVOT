import { authenticateUser } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { releaseHeldPhotos } from "@/server/services/object-processing";

export const runtime = "nodejs";

/** "Finish item" on the object photos screen (`id` is a catalog lot or an inventory item): cutting starts now. */
export const POST = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const user = await authenticateUser(req, "photo.capture");
  const { id } = await params;
  return json(await releaseHeldPhotos(user, id));
});
