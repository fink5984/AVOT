import { authenticateUser } from "@/server/auth/principal";
import { can } from "@/server/auth/permissions";
import { forbidden } from "@/server/errors";
import { json, parseJson, route } from "@/server/http";
import { chatMessageSchema, discardChat, getChat, sendChatMessage } from "@/server/services/description-chat";

type Ctx = { params: Promise<{ id: string }> };

/** The description chat of a book. Needs editing the item and using the AI; nothing is saved to the book before approval. */
const editor = async (req: Request) => {
  const user = await authenticateUser(req, "inventory.edit");
  if (!can(user.role, "ai.analyze")) throw forbidden();
  return user;
};

export const GET = route<Ctx>(async (req, { params }) => json(await getChat(await editor(req), (await params).id)));

export const POST = route<Ctx>(async (req, { params }) => {
  const user = await editor(req);
  return json(await sendChatMessage(user, (await params).id, await parseJson(req, chatMessageSchema)));
});

export const DELETE = route<Ctx>(async (req, { params }) => json(await discardChat(await editor(req), (await params).id)));
