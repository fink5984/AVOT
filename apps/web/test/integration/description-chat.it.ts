import { setWebSearchOverride } from "../../src/server/ai/research-providers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { updateItem } from "@/server/services/inventory";
import { getAiState } from "@/server/services/ai-analysis";
import { undoRewrite } from "@/server/services/ai-rewrite";
import { approveChat, discardChat, getChat, sendChatMessage } from "@/server/services/description-chat";
import { setProviderOverride } from "@/server/ai/providers";
import { ProviderError, type AiProvider, type ProviderRequest, type ProviderResponse } from "@/server/ai/providers/types";
import { createPhotographedBook as createBook, hasDb, makeOrg } from "./helpers";

class FakeProvider implements AiProvider {
  readonly name = "openai" as const;
  readonly model = "gpt-5.4-mini";
  requests: ProviderRequest[] = [];
  answers: (object | ProviderError)[] = [];
  async generate(req: ProviderRequest): Promise<ProviderResponse> {
    this.requests.push(req);
    const a = this.answers.shift() ?? new ProviderError("server", "אין תשובה מדומה");
    if (a instanceof ProviderError) throw a;
    return { text: JSON.stringify(a), usage: { inputTokens: 5000, cachedInputTokens: 0, outputTokens: 900, reasoningTokens: 0, extraReasoningTokens: 0 }, model: this.model, requestId: "r", finish: "completed" };
  }
}

const OLD = "ספר חובות הלבבות.\n\nמצב: כתמים.";
const answer = (description: string, over: object = {}) => ({ reply: "שילבתי.", changed: true, catalogHeadline: "חובות הלבבות", catalogDescription: description, boldPhrases: [], fields: [], ...over });

describe.skipIf(!hasDb)("description chat (real database, fake provider)", () => {
  let ctx: Awaited<ReturnType<typeof makeOrg>>;
  const fake = new FakeProvider();
  const saved = { ...process.env };

  beforeAll(async () => {
    process.env.OPENAI_API_KEY = "sk-it-not-used";
    process.env.BOOK_AI_PROVIDER = "openai";
    ctx = await makeOrg("chat");
    setProviderOverride(fake);
  });
  beforeEach(() => {
    fake.requests = [];
    fake.answers = [];
  });
  afterAll(() => {
    setProviderOverride(null);
    process.env = saved;
  });

  async function book() {
    const { item: b } = await createBook(ctx.admin, { title: "ספר חובות הלבבות" });
    await updateItem(ctx.admin, b.id, { catalogHeadline: "חובות הלבבות", catalogDescription: OLD, printYear: "תקנ\"ז" });
    return b.id;
  }
  const item = (id: string) => db.inventoryItem.findUniqueOrThrow({ where: { id } });

  it("keeps a draft, refines it, writes it only on approval and can undo it", async () => {
    const id = await book();
    const first = "ספר חובות הלבבות, עותקו של רבי פלוני.\n\nמצב: כתמים.";
    fake.answers = [answer(first, { boldPhrases: ["עותקו של רבי פלוני"] })];
    let chat = await sendChatMessage(ctx.admin, id, { message: "בעל העותק הוא רבי פלוני" });
    expect(chat.draft?.catalogDescription).toBe(first);
    expect((await item(id)).catalogDescription).toBe(OLD);

    const second = "ספר חובות הלבבות, עותקו של רבי פלוני מווילנא.\n\nמצב: כתמים.";
    fake.answers = [answer(second, { fields: [{ field: "printYear", value: "תקנ\"ח" }] })];
    chat = await sendChatMessage(ctx.admin, id, { message: "הוא מווילנא, והשנה תקנ\"ח" });
    // the second turn works on the draft and knows what was said before
    expect(fake.requests[1]!.userText).toContain(first.split("\n")[0]);
    expect(fake.requests[1]!.userText).toContain("בעל העותק הוא רבי פלוני");
    expect(chat.turns).toHaveLength(2);
    expect(chat.costUsd).toBeGreaterThan(0);

    await expect(approveChat(ctx.admin, id, chat.turns[0]!.id)).rejects.toThrow("הטיוטה השתנתה");
    chat = await approveChat(ctx.admin, id, chat.draft!.turnId);
    let now = await item(id);
    expect(now.catalogDescription).toBe(second);
    expect(now.printYear).toBe("תקנ\"ח");
    expect(JSON.stringify(now.textFormat)).toContain("עותקו של רבי פלוני");
    // the conversation stays, with who wrote and who approved
    expect(chat.turns).toHaveLength(2);
    expect(chat.turns[0]).toMatchObject({ by: "ADMIN", closed: null });
    expect(chat.turns[1]!.closed).toMatchObject({ how: "approved", by: "ADMIN" });
    expect(chat.draft).toBeNull();
    // another editor sees it all and continues it
    fake.answers = [answer(second, { changed: false })];
    const other = await sendChatMessage(ctx.editor, id, { message: "ומה לגבי הכריכה?" });
    expect(other.turns.map((t) => t.by)).toEqual(["ADMIN", "ADMIN", "EDITOR"]);
    expect(fake.requests.at(-1)!.userText).toContain("בעל העותק הוא רבי פלוני");
    expect(fake.requests.at(-1)!.userText).toContain("[הטיוטה אושרה ונשמרה]");

    const state = await getAiState(ctx.admin, id);
    expect(state.rewrites[0]).toMatchObject({ undoable: true, fields: expect.arrayContaining(["catalogDescription", "printYear"]) });
    await undoRewrite(ctx.admin, state.rewrites[0]!.id);
    now = await item(id);
    expect(now.catalogDescription).toBe(OLD);
    expect(now.printYear).toBe("תקנ\"ז");
  });

  it("does not overwrite an edit made after the draft, and rebuilds on the next message", async () => {
    const id = await book();
    fake.answers = [answer("טיוטה")];
    const chat = await sendChatMessage(ctx.admin, id, { message: "להוסיף" });
    await updateItem(ctx.admin, id, { catalogDescription: "נערך ביד" });
    await expect(approveChat(ctx.admin, id, chat.draft!.turnId)).rejects.toThrow("נערכו אחרי");
    expect((await getChat(ctx.admin, id)).draftStale).toBe(true);
    fake.answers = [answer("טיוטה חדשה")];
    const next = await sendChatMessage(ctx.admin, id, { message: "שוב" });
    expect(fake.requests.at(-1)!.userText).toContain("נערך ביד");
    expect(next.draft?.catalogDescription).toBe("טיוטה חדשה");
  });

  it("a question changes nothing, a failure is shown, starting over drops the draft", async () => {
    const id = await book();
    fake.answers = [answer("לא רלוונטי", { changed: false, reply: "השנה היא תקנ\"ז." })];
    let chat = await sendChatMessage(ctx.admin, id, { message: "מה השנה?" });
    expect(chat.draft).toBeNull();
    fake.answers = [];
    chat = await sendChatMessage(ctx.admin, id, { message: "תוסיף" });
    expect(chat.turns.at(-1)!.error).toBeTruthy();
    fake.answers = [answer("חדש")];
    chat = await sendChatMessage(ctx.admin, id, { message: "תוסיף" });
    expect(chat.draft).not.toBeNull();
    chat = await discardChat(ctx.admin, id);
    expect(chat.draft).toBeNull();
    expect(chat.turns).toHaveLength(3);
    expect(chat.turns.at(-1)!.closed?.how).toBe("discarded");
    expect((await item(id)).catalogDescription).toBe(OLD);
  });

  it("searches the web when the editor asks, writes from the findings and keeps the sources", async () => {
    const id = (await createBook(ctx.admin, { title: "ספר לחקירה" })).item.id;
    const searches: string[] = [];
    setWebSearchOverride(async (req) => {
      searches.push(req.userText);
      return { text: JSON.stringify({ findings: "רבי אלמוני כיהן כרב בעיר (אתר לדוגמה)" }), citations: [{ url: "https://example.org/rabbi", title: "example.org" }], searched: ["רבי אלמוני"], searches: 2, hostOnly: true, usage: null, model: "gemini-3.8-flash", requestId: null };
    });
    try {
      fake.answers = [answer("", { changed: false, research: ["רבי אלמוני, תולדותיו"] }), answer("תיאור עם רקע על רבי אלמוני")];
      const chat = await sendChatMessage(ctx.admin, id, { message: "תחקור על רבי אלמוני", research: true });
      expect(searches).toHaveLength(1);
      expect(fake.requests.at(-1)!.userText).toContain("כיהן כרב בעיר");
      expect(chat.draft!.catalogDescription).toContain("רבי אלמוני");
      expect(chat.turns[0]!.sources).toEqual([{ url: "https://example.org/rabbi", title: "example.org" }]);
      expect(chat.costUsd).toBeGreaterThan(0.02);
    } finally {
      setWebSearchOverride(null);
    }
  });
});
