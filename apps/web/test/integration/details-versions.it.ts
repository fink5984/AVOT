import { beforeAll, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { updateItem } from "@/server/services/inventory";
import { approveReview, startReview } from "@/server/services/item-review";
import { listDetailsVersions, restoreDetailsVersion } from "@/server/services/item-versions";
import { rebuildItemVersions } from "@/server/services/item-versions-rebuild";
import { restoreRun } from "@/server/services/ai-analysis";
import { readTextFormat, ITEM_FORMAT_FIELDS, sameSegments } from "@/lib/rich-text";
import { createPhotographedBook as createBook, hasDb, makeOrg } from "./helpers";

/*
 * "היסטוריית גרסאות" - the case of book 10000269: an editor approves, a second editor rewrites everything and approves
 * again, then someone wants the FIRST approval back. Every change of the details (with or without AI) and every approval
 * is a version; a version is looked at before it is restored; restoring swaps it in and the replaced details stay in the
 * history; changes made before versions were saved are rebuilt from the activity log.
 */
describe.skipIf(!hasDb)("book details versions (real database)", () => {
  let ctx: Awaited<ReturnType<typeof makeOrg>>;
  beforeAll(async () => {
    ctx = await makeOrg("versions");
  });

  const item = (id: string) => db.inventoryItem.findUniqueOrThrow({ where: { id } });
  const approve = async (id: string) => approveReview(ctx.admin, id, { detailsVersion: (await item(id)).detailsVersion });
  const boldDesc = (text: string, bold: string) => {
    const at = text.indexOf(bold);
    return { catalogDescription: [{ t: text.slice(0, at) }, { t: bold, b: true as const }, { t: text.slice(at + bold.length) }] };
  };

  async function twoApprovals() {
    const { item: book } = await createBook(ctx.editor, { title: "תולדות וזכרונות" });
    const descA = "תיאור ראשון: הנהגות ומכתב מאת רבי יחיאל.";
    await updateItem(ctx.editor, book.id, { author: "חיים יעקב ליכטענשטיין", catalogHeadline: "כותרת של צבי", catalogDescription: descA, edition: "מהדורה ראשונה", textFormat: boldDesc(descA, "רבי יחיאל") });
    await startReview(ctx.editor, book.id);
    await approve(book.id);
    const approvedA = await item(book.id);
    // the second editor changes everything and approves again
    await updateItem(ctx.admin, book.id, { catalogHeadline: "כותרת אחרת לגמרי", catalogDescription: "טקסט קצר אחר", edition: null, author: "רבי חיים יעקב" });
    await approve(book.id);
    return { id: book.id, approvedA, descA };
  }

  it("every change and every approval is a version, newest first, each compared with the current details", async () => {
    const { id, approvedA, descA } = await twoApprovals();
    const s = await listDetailsVersions(ctx.editor, id);
    expect(s.versions.map((v) => `${v.kind}:${v.source ?? ""}`)).toEqual(["APPROVED:", "EDIT:manual", "APPROVED:", "EDIT:manual", "EDIT:created"]);
    const [latest, adminEdit, first, editorEdit, created] = s.versions;
    expect(latest!.isCurrentApproval).toBe(true);
    expect(adminEdit!.isCurrent).toBe(true);
    expect(adminEdit!.label).toBe("עריכה ידנית");
    expect(adminEdit!.userName).toBe("ADMIN");
    expect(new Set(adminEdit!.stepFields)).toEqual(new Set(["author", "edition", "catalogHeadline", "catalogDescription"]));
    expect(editorEdit!.userName).toBe("EDITOR");
    expect(created!.label).toBe("קליטת הספר");
    expect(created!.values.title).toBe("תולדות וזכרונות");
    expect(first!.isCurrent).toBe(false);
    expect(first!.values.catalogDescription).toBe(descA);
    expect(first!.values.edition).toBe("מהדורה ראשונה");
    expect(first!.detailsVersion).toBe(approvedA.detailsVersion);
    expect(first!.descriptionSegs?.find((x) => x.b)?.t).toBe("רבי יחיאל");
    expect(new Set(first!.changedFields)).toEqual(new Set(["author", "edition", "catalogHeadline", "catalogDescription"]));
  });

  it("a person's consecutive autosaves are one version; another person's save is a new one", async () => {
    const { item: book } = await createBook(ctx.editor, { title: "שמירה אוטומטית" });
    await updateItem(ctx.editor, book.id, { author: "א" });
    await updateItem(ctx.editor, book.id, { author: "אב" });
    await updateItem(ctx.editor, book.id, { author: "אבג", printYear: "תרצ״א" });
    let s = await listDetailsVersions(ctx.editor, book.id);
    expect(s.versions.map((v) => v.source)).toEqual(["manual", "created"]);
    expect(s.versions[0]!.values.author).toBe("אבג");
    expect(s.versions[0]!.values.printYear).toBe("תרצ״א");
    await updateItem(ctx.admin, book.id, { author: "אבגד" });
    s = await listDetailsVersions(ctx.editor, book.id);
    expect(s.versions.map((v) => v.userName)).toEqual(["ADMIN", "EDITOR", "EDITOR"]);
  });

  it("restoring the first approval swaps it in exactly (values + bold); the replaced details stay in the history and can be swapped back", async () => {
    const { id, approvedA } = await twoApprovals();
    const before = await item(id);
    const first = (await listDetailsVersions(ctx.editor, id)).versions.filter((v) => v.kind === "APPROVED").at(-1)!;
    const r = await restoreDetailsVersion(ctx.editor, id, first.id, { detailsVersion: before.detailsVersion });
    expect(new Set(r.fields)).toEqual(new Set(["author", "edition", "catalogHeadline", "catalogDescription"]));

    const after = await item(id);
    for (const f of ["author", "edition", "catalogHeadline", "catalogDescription"] as const) expect(after[f]).toBe(approvedA[f]);
    expect(sameSegments(readTextFormat(after.textFormat, ITEM_FORMAT_FIELDS).catalogDescription!, readTextFormat(approvedA.textFormat, ITEM_FORMAT_FIELDS).catalogDescription!)).toBe(true);
    // a person's change of approved details: the approval no longer stands until someone approves again
    expect(after.reviewStatus).toBe("IN_REVIEW");
    expect(after.detailsVersion).toBe(before.detailsVersion + 1);

    const s = await listDetailsVersions(ctx.editor, id);
    const [restored, replaced] = s.versions;
    expect(restored!.source).toBe("restore");
    expect(restored!.label).toContain("החזרת הגרסה המאושרת");
    expect(restored!.isCurrent).toBe(true);
    // the replaced details were already a version (the second approval): kept, not duplicated
    expect(replaced!.kind).toBe("APPROVED");
    expect(replaced!.values.catalogHeadline).toBe("כותרת אחרת לגמרי");
    const log = await db.auditLog.findFirstOrThrow({ where: { inventoryItemId: id, action: "item_version.restored" } });
    expect((log.data as { versionId: string }).versionId).toBe(first.id);

    // and back: the replaced details return the same way
    await restoreDetailsVersion(ctx.editor, id, replaced!.id, { detailsVersion: after.detailsVersion });
    expect((await item(id)).catalogHeadline).toBe("כותרת אחרת לגמרי");
  });

  it("refuses a restore over newer details (409) and a version identical to the current details; other organizations see nothing", async () => {
    const { id } = await twoApprovals();
    const versions = (await listDetailsVersions(ctx.editor, id)).versions;
    const latest = versions[0]!;
    const first = versions.filter((v) => v.kind === "APPROVED").at(-1)!;
    const stale = (await item(id)).detailsVersion - 1;
    await expect(restoreDetailsVersion(ctx.editor, id, first.id, { detailsVersion: stale })).rejects.toThrow(/השתנו/);
    await expect(restoreDetailsVersion(ctx.editor, id, latest.id, { detailsVersion: (await item(id)).detailsVersion })).rejects.toThrow(/זהה/);
    const other = await makeOrg("versions-other");
    await expect(listDetailsVersions(other.editor, id)).rejects.toThrow();
    await expect(restoreDetailsVersion(other.editor, id, first.id, { detailsVersion: (await item(id)).detailsVersion })).rejects.toThrow();
  });

  it("an AI undo is a version of its own, and the details it replaced (edited and approved after the run) stay in the history", async () => {
    const { item: book } = await createBook(ctx.editor, { title: "ביטול ניתוח" });
    const cur = await item(book.id);
    const values = { title: cur.title, subtitle: null, author: null, printPlace: null, printYear: null, publisher: null, edition: null, extent: null, bibliographicNotes: null, conditionNotes: null, itemType: cur.itemType, catalogHeadline: null, catalogDescription: null };
    // a completed run that wrote the author (as the worker records it)
    const run = await db.inventoryAnalysis.create({
      data: { organizationId: ctx.org.id, inventoryItemId: book.id, kind: "catalog_ai", status: "COMPLETED", snapshot: { values, textFormat: null, detailsVersion: cur.detailsVersion }, applied: { written: { author: "מחבר מה-AI" }, decisions: {}, review: [], warnings: [], lot: null, imagesChanged: false }, finishedAt: new Date() },
    });
    await db.inventoryItem.update({ where: { id: book.id }, data: { author: "מחבר מה-AI", detailsVersion: { increment: 1 } } });
    await updateItem(ctx.editor, book.id, { author: "מחבר שעורך תיקן" });
    await approve(book.id);
    await restoreRun(ctx.editor, run.id);
    expect((await item(book.id)).author).toBeNull();
    const s = await listDetailsVersions(ctx.editor, book.id);
    expect(s.versions[0]!.source).toBe("ai_undo");
    expect(s.versions[0]!.label).toBe("ביטול ניתוח AI");
    expect(s.versions[1]!.kind).toBe("APPROVED");
    expect(s.versions[1]!.values.author).toBe("מחבר שעורך תיקן");
  });

  it("changes and approvals made before versions were saved are rebuilt from the activity log as they were saved live", async () => {
    const { id } = await twoApprovals();
    const live = await db.inventoryDetailsVersion.findMany({ where: { inventoryItemId: id }, orderBy: { at: "asc" } });
    // as if all of it had happened before this feature: no saved versions
    await db.inventoryDetailsVersion.deleteMany({ where: { inventoryItemId: id } });
    const r = await rebuildItemVersions(id, { write: true });
    expect(r.mismatches).toEqual([]);
    // the values a book was received with are not in the log (only its name): that first state is not guessed
    expect(r.skipped.map((s) => s.reason)).toEqual([expect.stringContaining("ערכים לא ידועים")]);
    const rebuilt = await db.inventoryDetailsVersion.findMany({ where: { inventoryItemId: id }, orderBy: { at: "asc" } });
    const comparable = live.filter((v) => v.source !== "created");
    expect(rebuilt.map((v) => `${v.kind}:${v.source ?? ""}`)).toEqual(comparable.map((v) => `${v.kind}:${v.source ?? ""}`));
    rebuilt.forEach((v, i) => {
      expect(v.reconstructed).toBe(true);
      expect(v.values).toEqual(comparable[i]!.values);
      expect(v.userId).toBe(comparable[i]!.userId);
      if (v.kind === "APPROVED") expect(v.detailsVersion).toBe(comparable[i]!.detailsVersion);
    });
    // the bold a person set by hand is not in the log ("formatting saved" only) and the text changed before any record of
    // it: those states say their formatting is unknown - never a guess. The later ones are known (no formatting).
    expect(rebuilt.map((v) => v.formatKnown)).toEqual([false, false, true, true]);
    // running it again replaces its own rebuilt rows: nothing doubles
    await rebuildItemVersions(id, { write: true });
    expect(await db.inventoryDetailsVersion.count({ where: { inventoryItemId: id } })).toBe(4);
  });
});
