import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { restoreDetailsVersion, restoreVersionSchema } from "@/server/services/item-versions";

type Ctx = { params: Promise<{ id: string; versionId: string }> };

/** "החזרה לגרסה זו": the version replaces the current details; the current details are kept as a version. */
export const POST = route<Ctx>(async (req, { params }) => {
  const user = await authenticateUser(req, "inventory.edit");
  const { id, versionId } = await params;
  return json(await restoreDetailsVersion(user, id, versionId, await parseJson(req, restoreVersionSchema)));
});
