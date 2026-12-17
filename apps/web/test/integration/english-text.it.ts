import { beforeAll, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { setItemEnglish } from "@/server/services/english-text";
import { updateItem } from "@/server/services/inventory";
import { approveReview, startReview } from "@/server/services/item-review";
import { createPhotographedBook as createBook, hasDb, makeOrg } from "./helpers";

describe.skipIf(!hasDb)("English headline and description: one approval with the Hebrew (real database)", () => {
  let ctx: Awaited<ReturnType<typeof makeOrg>>;
  beforeAll(async () => {
    ctx = await makeOrg("english");
  });
  const item = (id: string) => db.inventoryItem.findUniqueOrThrow({ where: { id } });
  const approve = async (id: string) => approveReview(ctx.admin, id, { detailsVersion: (await item(id)).detailsVersion });

  it("a change of the English ends the approval, approving again covers both, and saving the same text changes nothing", async () => {
    const { item: book } = await createBook(ctx.editor, { title: "ספר" });
    await updateItem(ctx.editor, book.id, { catalogHeadline: "כותרת", catalogDescription: "תיאור" });
    await startReview(ctx.editor, book.id);
    await approve(book.id);
    const before = await item(book.id);

    const saved = await setItemEnglish(ctx.editor, book.id, { title: " Title ", description: "Text" });
    expect(saved).toMatchObject({ title: "Title", reviewStatus: "IN_REVIEW" });
    expect(await item(book.id)).toMatchObject({ headlineEn: "Title", descriptionEn: "Text", reviewStatus: "IN_REVIEW", detailsVersion: before.detailsVersion + 1, catalogHeadline: "כותרת" });
    // what was on the screen before the change cannot be approved unseen
    await expect(approveReview(ctx.admin, book.id, { detailsVersion: before.detailsVersion })).rejects.toThrow();

    await approve(book.id);
    await setItemEnglish(ctx.editor, book.id, { title: "Title", description: "Text" });
    expect(await item(book.id)).toMatchObject({ reviewStatus: "APPROVED", detailsVersion: before.detailsVersion + 1 });
  });
});

describe.skipIf(!hasDb)("English: bold is kept, and a change of bold alone is a change (real database)", () => {
  it("saves the formatting and clears to an empty string, not to nothing", async () => {
    const ctx = await makeOrg("english-bold");
    const { item: book } = await createBook(ctx.editor, { title: "ספר" });
    const read = () => db.inventoryItem.findUniqueOrThrow({ where: { id: book.id } });
    await setItemEnglish(ctx.editor, book.id, { title: "T", description: "A bold line" });
    const v = (await read()).detailsVersion;
    await setItemEnglish(ctx.editor, book.id, { title: "T", description: "A bold line", format: [{ t: "A " }, { t: "bold", b: true }, { t: " line" }] });
    expect(await read()).toMatchObject({ detailsVersion: v + 1, descriptionEnFormat: [{ t: "A " }, { t: "bold", b: true }, { t: " line" }] });
    await setItemEnglish(ctx.editor, book.id, { title: "", description: "" });
    expect(await read()).toMatchObject({ headlineEn: "", descriptionEn: "", descriptionEnFormat: null });
  });
});
