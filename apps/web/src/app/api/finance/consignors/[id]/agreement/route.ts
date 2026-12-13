import { z } from "zod";
import { authenticateUser } from "@/server/auth/principal";
import { json, parseJson, route } from "@/server/http";
import { agreementSchema, getAgreement, previewAgreement, setAgreement } from "@/server/finance/commissions";

/** ?rate=… also says how many existing items each way of applying it would change */
export const GET = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const user = await authenticateUser(req, "commission.view");
  const id = z.string().uuid().parse((await params).id);
  const rate = new URL(req.url).searchParams.get("rate");
  return json({ ...(await getAgreement(user, id)), ...(rate === null ? {} : { preview: await previewAgreement(user, id, rate) }) });
});

export const PUT = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const user = await authenticateUser(req, "commission.edit");
  const id = z.string().uuid().parse((await params).id);
  return json(await setAgreement(user, id, await parseJson(req, agreementSchema)));
});
