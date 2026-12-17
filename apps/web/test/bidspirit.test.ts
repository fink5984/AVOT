import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { BidspiritAdapter, flattenFields, parseLot, parseSale, parseSellerRow } from "@/server/bidspirit/adapter";
import { BidspiritClient, INTERNAL, type SessionState, type Transport } from "@/server/bidspirit/client";
import { normalizeBaseUrl } from "@/server/bidspirit/connection";
import { diffPayload } from "@/server/bidspirit/diff";
import { toUploadJpeg } from "@/server/bidspirit/images";
import { headlineInDescription, mapLot, payloadHash, type SourceLot } from "@/server/bidspirit/mapper";
import { memoryStore, MOCK_MFA_CODE, mockTransport } from "@/server/bidspirit/mock";
import { htmlToText } from "@/server/bidspirit/html";
import { looselySame, remoteChanges, sameValue, verifyLot } from "@/server/bidspirit/verify";

const source: SourceLot = {
  lotId: "l1",
  lotNumber: 57,
  title: "ספר ",
  description: 'שורה ראשונה  \r\nשורה "שנייה"',
  author: null,
  condition: "טוב",
  price: "150.00",
  categoryName: "חסידות",
  tags: [],
  members: [{ itemId: "i1", inventoryNumber: "10000001", title: "א" }],
  images: [
    { key: "a:1", fingerprint: "x", kind: "photo", storageKey: "k1", rotation: 0, inventoryItemId: "i1", label: "1" },
    { key: "a:2", fingerprint: "y", kind: "photo", storageKey: "k2", rotation: 0, inventoryItemId: "i1", label: "2" },
  ],
};
const map = (s: SourceLot) => mapLot(s, { categoryIds: new Map([["חסידות", "8"]]) });

describe("the headline inside the description", () => {
  const as = (s: SourceLot) => mapLot(s, { categoryIds: new Map(), headlineInDescription: true });

  it("goes first, bold, with one empty line under it, and the title field goes empty", () => {
    const p = as({ ...source, title: "ספר <נדיר> ", description: "תיאור" });
    expect(p.fields).toMatchObject({ mainLangName: "", mainLangDesc: "<b>ספר &lt;נדיר&gt;</b> <br /><br />תיאור" });
    // the screens still call the lot by its headline
    expect(p.title).toBe("ספר <נדיר>");
    expect(as({ ...source, description: null }).fields.mainLangDesc).toBe("<b>ספר</b>");
    expect(as({ ...source, title: null }).fields).toMatchObject({ mainLangName: "", mainLangDesc: map(source).fields.mainLangDesc });
  });

  it("is what the platform gives back, whatever line breaks it adds", () => {
    const p = as({ ...source, title: "ספר", description: "תיאור" });
    expect(looselySame("mainLangDesc", p.fields.mainLangDesc, "<b>ספר</b> \n<br /> \n<br />תיאור")).toBe(true);
  });

  it("is for catalog 9 and the catalogs after it only", () => {
    expect(headlineInDescription({ createdAt: new Date("2026-12-08T13:00:00Z") })).toBe(true);
    expect(headlineInDescription({ createdAt: new Date("2026-12-02T13:00:00Z") })).toBe(false);
  });
});

describe("bidspirit mapping and diff", () => {
  it("maps plain text, whole prices and a category matched by name", () => {
    const p = map(source);
    expect(p.fields).toMatchObject({ itemIndex: "57", mainLangName: "ספר", mainLangDesc: 'שורה ראשונה<br />שורה "שנייה"', mainLangAuthor: "", startPrice: "150", currency: "USD", categoryId: "8", internalCatalogNumber: "10000001" });
    expect(mapLot(source, { categoryIds: new Map() }).fields).not.toHaveProperty("categoryId");
    // a combined lot carries every book's inventory number
    expect(map({ ...source, members: [...source.members, { itemId: "i2", inventoryNumber: "10000002", title: "ב" }] }).fields.internalCatalogNumber).toBe("10000001, 10000002");
  });

  it("the author is never sent: the field goes empty, which clears one that was sent before", () => {
    const withAuthor = { ...source, author: "רבי יואל טייטלבוים" };
    expect(map(withAuthor).fields.mainLangAuthor).toBe("");
    expect(payloadHash(map(withAuthor))).toBe(payloadHash(map(source)));
  });

  it("commas that follow each other come back from the platform with spaces between them: the same text", () => {
    expect(sameValue("mainLangDesc", "בני משפחת , ,, ,מקהילת פאפא", "בני משפחת ,,,,מקהילת פאפא")).toBe(true);
    expect(sameValue("mainLangDesc", "אחד, שניים", "אחד שניים")).toBe(false);
    // a comma with no space after it comes back with one
    expect(sameValue("mainLangDesc", "מהדורה זו שלפנינו, לא מציין שנת ומקום דפוס , רק מעתיקה", "מהדורה זו שלפנינו,לא מציין שנת ומקום דפוס ,רק מעתיקה")).toBe(true);
  });

  it("the check after an upload ignores every difference of spacing and of the look of punctuation, never of the letters", () => {
    const sent = 'ספר "נדיר" (תר"ט), מהדורה ראשונה...\nפסקה שנייה - עם מקף,ללא רווח ,ועם רווח לפני.';
    for (const there of [
      'ספר   "נדיר"  ( תר"ט ) ,  מהדורה ראשונה…\n\nפסקה שנייה – עם מקף, ללא רווח , ועם רווח לפני.',
      'ספר&nbsp;&quot;נדיר&quot; (תר&quot;ט),מהדורה ראשונה...<br />פסקה שנייה \u2014 עם מקף ,ללא רווח,ועם רווח לפני .',
      'ספר “נדיר” (תר״ט), מהדורה ראשונה... פסקה שנייה ־ עם מקף,ללא רווח,ועם רווח לפני.',
      'ספר \u200f"נדיר"\u200f\t(תר"ט),\u00a0מהדורה ראשונה...\r\nפסקה שנייה - עם מקף , ללא רווח , ועם\u202fרווח לפני.',
    ]) expect(looselySame("mainLangDesc", sent, there)).toBe(true);
    // a letter, a digit or a mark that is not ours is still a difference
    expect(looselySame("mainLangDesc", sent, sent.replace("נדיר", "נדירה"))).toBe(false);
    expect(looselySame("mainLangDesc", sent, sent.replace("תר\"ט", "תר\"י"))).toBe(false);
    expect(looselySame("mainLangDesc", "אחד, שניים", "אחד שניים")).toBe(false);
    expect(looselySame("mainLangName", "ספר א", "ספר ב")).toBe(false);
  });

  it("a double space in a title is not a difference (the platform keeps one)", () => {
    expect(map({ ...source, title: 'אב"ד בערגסזז  מונקאטש' }).fields.mainLangName).toBe('אב"ד בערגסזז מונקאטש');
    expect(sameValue("mainLangName", "בערגסזז  מונקאטש", "בערגסזז מונקאטש")).toBe(true);
    expect(sameValue("mainLangName", "בערגסזז מונקאטש", "בערגסזזמונקאטש")).toBe(false);
  });

  it("sends no separate condition report: the field goes empty, which clears an older one", () => {
    expect(source.condition).toBeTruthy();
    expect(map(source).fields.mainLangConditionReport).toBe("");
  });

  /*
   * The house's rule: a release must not send every lot again. A lot counts as changed when this value changes, so a
   * code change that moves it marks EVERY uploaded lot as changed - automatic catalogs would re-send them all. Do not
   * update the expected value to make the test pass: apply the new behaviour only to lots that change in AVOT, or ask
   * the house first (and run scripts/bidspirit-resend-check.ts to say how many).
   */
  it("a release does not make unchanged lots look changed", () => {
    const lot = { ...source, sellerId: "900", tags: ["judaica_books"], tagsManual: false };
    expect(payloadHash(mapLot(lot, { largeDisplay: true, categoryIds: new Map([["חסידות", "8"]]) }))).toBe("2e1bc50ce636e74f52f16f8cc969745d8f4539708dffb7c005a74e3069fa384e");
  });

  it("hidden is sent only for a lot somebody hid or showed, so untouched lots are not sent again", () => {
    expect(map(source).fields).not.toHaveProperty("isHidden");
    expect(payloadHash(map({ ...source, hidden: null }))).toBe(payloadHash(map(source)));
    expect(map({ ...source, hidden: true }).fields.isHidden).toBe("true");
    expect(map({ ...source, hidden: false }).fields.isHidden).toBe("false");
  });

  it("the hash changes only with what is sent", () => {
    const p = map(source);
    expect(payloadHash(map({ ...source, images: source.images.map((i) => ({ ...i, storageKey: `moved/${i.storageKey}` })) }))).toBe(payloadHash(p));
    expect(payloadHash(map({ ...source, price: "151.00" }))).not.toBe(payloadHash(p));
  });

  it("tells added, replaced, removed and reordered pictures apart", () => {
    const before = map(source);
    const reordered = diffPayload(before, map({ ...source, images: [...source.images].reverse() }));
    expect(reordered.images).toMatchObject({ reordered: true, mainChanged: true, added: [], removed: [], replaced: [] });
    const replaced = diffPayload(before, map({ ...source, images: [source.images[0]!, { ...source.images[1]!, fingerprint: "z" }] }));
    expect(replaced.images).toMatchObject({ replaced: ["2"], added: [], removed: [], reordered: false });
    expect(diffPayload(before, before).any).toBe(false);
  });
});

describe("bidspirit long texts are HTML", () => {
  it("sends line breaks, bold and underline as markup, and escapes what is only text", () => {
    const p = map({ ...source, description: "כותרת <ו> & עוד\nשורה", descriptionFormat: [{ t: "כותרת", b: true }, { t: " <ו> & " }, { t: "עוד", u: true }, { t: "\nשורה" }] });
    expect(p.fields.mainLangDesc).toBe("<b>כותרת</b> &lt;ו&gt; &amp; <u>עוד</u><br />שורה");
  });

  it("reads back letters the server stores by name", () => {
    expect(sameValue("mainLangDesc", "הומנה (Humenné, סלובקיה) Kroměříž", "הומנה (Humenn&eacute;, סלובקיה) Kroměř&iacute;ž")).toBe(true);
    expect(sameValue("mainLangName", "Éd. “Zürich” – 1809", "&Eacute;d. &ldquo;Z&uuml;rich&rdquo; &ndash; 1809")).toBe(true);
    // a different letter is still a difference
    expect(sameValue("mainLangDesc", "Humenné", "Humenn&Eacute;")).toBe(false);
  });

  it("compares what a reader sees, not how the server re-wrote it", () => {
    const sent = '<b>כותרת</b> "א"<br />שורה שנייה';
    expect(sameValue("mainLangDesc", sent, "<div>\n  <strong>כותרת</strong> &quot;א&quot;\n  <br>\n  שורה שנייה\n</div>")).toBe(true);
    // a lost line break or a lost bold is a real difference
    expect(sameValue("mainLangDesc", sent, '<b>כותרת</b> "א" שורה שנייה')).toBe(false);
    expect(sameValue("mainLangDesc", sent, 'כותרת "א"<br />שורה שנייה')).toBe(false);
    expect(htmlToText("<p><br /></p> \n<p>א&nbsp;ב</p>")).toBe("א ב");
  });
});

describe("bidspirit verification", () => {
  const p = map(source);
  const lot = (over: Record<string, unknown> = {}, images = ["1.jpg", "2.jpg"]) => ({ id: "9", itemIndex: "57", fields: { ...p.fields, ...over }, images });

  it("ignores differences of form", () => {
    expect(verifyLot(p, lot({ startPrice: 150, mainLangDesc: "שורה ראשונה<br>שורה &quot;שנייה&quot;", currency: "usd" }), ["1.jpg", "2.jpg"]).ok).toBe(true);
  });

  it("fails on a different value or order; an unreadable core field is not 'verified'", () => {
    expect(verifyLot(p, lot({ mainLangName: "אחר" }), ["1.jpg", "2.jpg"]).ok).toBe(false);
    expect(verifyLot(p, lot({}, ["2.jpg", "1.jpg"]), ["1.jpg", "2.jpg"]).ok).toBe(false);
    const { startPrice: _gone, ...fields } = p.fields;
    const missing = verifyLot(p, { id: "9", itemIndex: "57", fields, images: ["1.jpg", "2.jpg"] }, ["1.jpg", "2.jpg"]);
    expect(missing.ok).toBe(false);
    expect(missing.checks.find((c) => c.field === "startPrice")!.result).toBe("unverifiable");
  });

  it("a platform value that already equals what we are about to send is not a conflict", () => {
    const baseline = { fields: { startPrice: "100" }, images: null };
    expect(remoteChanges(baseline, lot({ startPrice: "120" }), { startPrice: "120" })).toEqual([]);
    expect(remoteChanges(baseline, lot({ startPrice: "130" }), { startPrice: "120" })).toHaveLength(1);
  });
});

describe("bidspirit sellers list", () => {
  const row = () => Object.assign(new Array(56).fill(""), { 0: "3900", 1: "APPROVED", 3: "פלוני", 4: "אלמוני", 40: "SHOULD_ADD_VAT" });

  it("reads the table by position, and refuses a table that moved", () => {
    expect(parseSellerRow(row())).toEqual({ id: "3900", firstName: "פלוני", lastName: "אלמוני", email: "", phone: "" });
    // a column added at the end does not stop the list from being read
    expect(parseSellerRow([...row(), ""])).toMatchObject({ id: "3900", lastName: "אלמוני" });
    expect(parseSellerRow(row().slice(1))).toBeNull();
    expect(parseSellerRow(Object.assign(row(), { 0: "פלוני" }))).toBeNull();
    expect(parseSellerRow(Object.assign(row(), { 40: "050-1234567" }))).toBeNull();
  });
});

describe("bidspirit client", () => {
  const memory = (initial: SessionState | null = null) => {
    let state = initial;
    return { get: () => state, set: (v: SessionState | null) => void (state = v) };
  };
  const client = (transport: Transport, writes: boolean, session = memory()) => new BidspiritClient({ baseUrl: "https://mock.bidspirit.com", transport, writes, user: "u", password: "top-secret", token: "t", clientVersion: "1", localId: "l", session });

  it("sends nothing that writes when writing is off", async () => {
    const store = memoryStore();
    const adapter = new BidspiritAdapter(client(mockTransport(store), false));
    expect(await adapter.listLots("227")).toEqual([]);
    await expect(adapter.saveLot("227", { itemIndex: "1" }, null)).rejects.toMatchObject({ kind: "writes_disabled" });
    await expect(adapter.uploadImage("a.jpg", Buffer.from("x"))).rejects.toMatchObject({ kind: "writes_disabled" });
    await expect(adapter.createSale({ name: "n", number: "1", date: "2027-01-01", time: "19:00", currency: "USD" })).rejects.toMatchObject({ kind: "writes_disabled" });
    expect(store.read().sales[0]!.lots).toEqual([]);
  });

  const newSale = { name: "מכירה חדשה", number: "99", date: "2027-02-01", time: "19:00", currency: "USD" };
  /** an account without the official token, like the house's: the console's own requests */
  const console_ = (transport: Transport) => new BidspiritAdapter(new BidspiritClient({ baseUrl: "https://mock.bidspirit.com", transport, writes: true, user: "u", password: "p", clientVersion: "1", localId: "l", session: memory() }));

  it("opens a sale the way the console does: visible, unpublished, and only the new one is written", async () => {
    const store = memoryStore();
    const untouched = structuredClone(store.read().sales[0]);
    const id = await console_(mockTransport(store)).createSale(newSale);
    expect(store.read().sales).toHaveLength(2);
    expect(store.read().sales[0]).toEqual(untouched);
    expect(store.read().sales[1]).toMatchObject({ id: Number(id), name: "מכירה חדשה", number: "99", currency: "USD", date: "2027-02-01", time: "19:00", published: false, hidden: false });
    await console_(mockTransport(store)).createSale({ ...newSale, number: "100", hidden: true });
    expect(store.read().sales[2]).toMatchObject({ hidden: true });
  });

  it("finds the new sale even when the answer does not name it", async () => {
    const store = memoryStore();
    const real = mockTransport(store);
    const silent: Transport = async (url, init) => {
      const res = await real(url, init);
      return url.includes("/admin/auctions/create.api") ? new Response("{}") : res;
    };
    await console_(silent).createSale(newSale);
    expect(store.read().sales.map((s) => s.number)).toEqual(["45", "99"]);
  });

  it("names a sale that was opened and not completed", async () => {
    const store = memoryStore();
    const state = store.read();
    state.faults = [{ op: "days/save", kind: "reject", times: 1 }];
    store.write(state);
    const failed = await console_(mockTransport(store))
      .createSale(newSale)
      .catch((e) => e);
    const opened = String(store.read().sales[1]!.id);
    expect(failed).toMatchObject({ kind: "rejected", opts: { outcomeUnknown: true, saleId: opened } });
    expect(failed.message).toContain(opened);
  });

  it("never repeats the password back in an error", async () => {
    const echo: Transport = async () => new Response(JSON.stringify({ response: { errorType: "VALIDATION", message: "bad password top-secret" } }));
    await expect(client(echo, true).login()).rejects.toThrow(/\*\*\*/);
    await client(echo, true)
      .login()
      .catch((e: Error) => expect(e.message).not.toContain("top-secret"));
  });

  it("reads an empty answer the way the real server sends it: nothing to return", async () => {
    const empty: Transport = async () => new Response("{}", { headers: { "set-cookie": "s=1" } });
    // a refused password is recognised as such (and then nothing retries by itself)
    await expect(client(empty, true).login()).rejects.toMatchObject({ kind: "auth" });
    const signedIn = client(empty, true, memory({ cookies: { JSESSIONID: "1" }, localId: "l", clientVersion: "1" }));
    const adapter = new BidspiritAdapter(signedIn);
    await expect(adapter.moveImage("1", "a.jpg", 0)).resolves.toBeUndefined();
    await expect(signedIn.internal(INTERNAL.lotByIndex, { auctionId: "1", itemIndex: "2" })).resolves.toBeNull();
  });

  it("signs in as the admin console does, asks for the code, and keeps the verified sign-in", async () => {
    const store = memoryStore();
    store.write({ ...store.read(), mfaRequired: true });
    const seen: string[] = [];
    const inner = mockTransport(store);
    const spy: Transport = (url, init) => (seen.push(new URL(url).pathname), inner(url, init));
    const session = memory();
    const first = client(spy, false, session);
    await expect(first.internal(INTERNAL.getAll)).rejects.toMatchObject({ kind: "mfa" });
    expect(seen).toEqual(["/html/adminConsole/", "/api/system/settings/getPublicSettings.api", "/api/admin/system/sessions/create.api"]);
    expect(session.get()).toMatchObject({ localId: "mock-local", clientVersion: "1.0.0", cookies: { SystemIdentity: "mock-device" } });
    await first.sendMfaCode();
    await first.submitMfaCode(MOCK_MFA_CODE, "phone");
    // another client of the same stored sign-in does not sign in again, so no new code is needed
    seen.length = 0;
    await client(spy, false, session).internal(INTERNAL.getAll);
    expect(seen).toEqual(["/api/admin/auctions/get/getAll.api"]);
  });

  it("creates a lot with the console's own fields and the currency sign", async () => {
    const sent: URLSearchParams[] = [];
    const store = memoryStore();
    const inner = mockTransport(store);
    const spy: Transport = (url, init) => {
      if (url.includes("saveAuctionLot")) sent.push(new URLSearchParams(init.body as string));
      return inner(url, init);
    };
    const adapter = new BidspiritAdapter(client(spy, true));
    const id = await adapter.saveLot("227", { itemIndex: "1", currency: "USD" }, null);
    expect(Object.fromEntries(sent[0]!)).toMatchObject({ newLot: "true", catalogType: "AUCTION", currency: "$", itemIndex: "1" });
    await adapter.saveLot("227", { itemIndex: "1", currency: "USD" }, await adapter.getLot("227", id));
    expect(sent[1]!.has("newLot")).toBe(false);
    expect(sent[1]!.get("id")).toBe(id);
    expect(parseSale({ id: 1, currency: "$" })!.currency).toBe("USD");
    // as the real server describes a sale
    const sale = (state: string, publishedToPortal: boolean) => parseSale({ id: 225, auctionNumber: "7", mainLangName: "ניסוי", currency: "$", state, publishedToPortal, auctionDays: [{ startDate: "2026-07-30" }] })!;
    expect(sale("PENDING", false)).toMatchObject({ number: "7", name: "ניסוי", published: false, date: "2026-07-30" });
    expect(sale("PENDING", true).published).toBe(true);
    expect(sale("ARCHIVED", false).published).toBe(true);
    // the CATALOG is published only when the "Publish catalog" button moved the sale out of PENDING (an announced sale is still PENDING)
    expect(sale("PENDING", true).catalogPublished).toBe(false);
    expect(sale("READY", true).catalogPublished).toBe(true);
    expect(sale("ENDED", true).catalogPublished).toBe(true);
    expect(parseSale({ id: 1, publishedToPortal: true })!.catalogPublished).toBeNull();
  });

  it("moves an item with the platform's own move, and refuses two items with one number", async () => {
    const store = memoryStore();
    const adapter = new BidspiritAdapter(client(mockTransport(store), true));
    await client(mockTransport(store), true).login().catch(() => undefined);
    const ids: string[] = [];
    for (let i = 1; i <= 5; i++) ids.push(await adapter.saveLot("227", { itemIndex: String(i), mainLangName: `פריט ${i}` }, null));
    // the number of a neighbour is refused, as on the real server
    await expect(adapter.saveLot("227", { itemIndex: "2" }, (await adapter.getLot("227", ids[0]!, "1"))!)).rejects.toMatchObject({ kind: "rejected" });
    // the first item goes to the end: one request, everybody else steps up
    const changed = await adapter.moveLot("227", ids[0]!, 5);
    expect(changed[ids[0]!]).toBe("5");
    expect(Object.keys(changed)).toHaveLength(5);
    const now = Object.fromEntries((await adapter.listLots("227")).map((l) => [l.id, l.itemIndex]));
    expect(ids.map((id) => now[id])).toEqual(["5", "1", "2", "3", "4"]);
  });

  it("does not guess an unknown answer", async () => {
    const odd: Transport = async () => new Response(JSON.stringify({ response: { rows: [] } }), { headers: { "set-cookie": "s=1" } });
    await expect(new BidspiritAdapter(client(odd, true)).listLots("1")).rejects.toMatchObject({ kind: "contract" });
    expect(parseLot({ id: 1 })).toBeNull();
    expect(parseLot({ id: 1, itemIndex: 5 })).toMatchObject({ images: null });
    expect(flattenFields({ a: 1, b: null, c: ["x", "y"], d: { e: 1 }, f: false })).toEqual({ values: { a: "1", c: "x,y", f: "false" }, dropped: ["d"] });
  });

  it("accepts only bidspirit.com addresses, and test mode only a test host", () => {
    expect(normalizeBaseUrl("https://otzarot.bidspirit.com/admin", "LIVE")).toBe("https://otzarot.bidspirit.com");
    expect(normalizeBaseUrl("https://otzarot-qa.bidspirit.com", "TEST")).toBe("https://otzarot-qa.bidspirit.com");
    for (const bad of ["http://otzarot.bidspirit.com", "https://bidspirit.com.evil.example", "https://localhost", "https://user:p@otzarot.bidspirit.com"]) expect(() => normalizeBaseUrl(bad, "LIVE")).toThrow();
    expect(() => normalizeBaseUrl("https://otzarot.bidspirit.com", "TEST")).toThrow();
  });
});

describe("bidspirit pictures", () => {
  it("bakes the EXIF orientation and AVOT's rotation into the pixels", async () => {
    // stored 200x100 with "rotate 90" in EXIF: upright it is 100x200
    const sideways = await sharp({ create: { width: 200, height: 100, channels: 3, background: "#fff" } }).withMetadata({ orientation: 6 }).jpeg().toBuffer();
    const upright = await sharp(await toUploadJpeg(sideways, 0)).metadata();
    expect([upright.width, upright.height, upright.orientation]).toEqual([100, 200, undefined]);
    const turned = await sharp(await toUploadJpeg(sideways, 90)).metadata();
    expect([turned.width, turned.height]).toEqual([200, 100]);
  });
});
