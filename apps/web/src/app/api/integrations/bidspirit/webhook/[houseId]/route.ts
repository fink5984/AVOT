import { receiveWebhook } from "@/server/bidspirit/webhook";
import { log } from "@/server/log";

type Ctx = { params: Promise<{ houseId: string }> };

/**
 * The address Bidspirit posts to. No session: the caller is proven by the signature of the raw body, which is read as
 * text exactly as it arrived (a re-serialised body would not match).
 */
export async function POST(req: Request, { params }: Ctx) {
  try {
    const raw = await req.text();
    const reply = await receiveWebhook((await params).houseId, req.headers, raw);
    return Response.json(reply.body, { status: reply.status, headers: { "cache-control": "no-store" } });
  } catch (err) {
    log.error("bidspirit webhook route", { err });
    return Response.json({ success: false }, { status: 500 });
  }
}
