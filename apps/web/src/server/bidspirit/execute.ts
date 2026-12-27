import { createHash } from "node:crypto";
import type { LotPayload, PictureRef } from "./mapper";
import { PlatformError, type RemoteLot, type SalesPlatform } from "./platform";
import { hasPlatformTags, tagList } from "./tags";
import { baselineOf, looselySame, remoteChanges, sameValue, verifyLot, type Baseline, type Check, type RemoteChange, type Verification } from "./verify";

/*
 * Brings ONE lot on the platform to the frozen payload. The same code serves the catalog synchronization (state in the
 * database) and the live smoke test (state in memory).
 *
 * Safe to run again at any point:
 *  - every step is recorded before / after it (state.save, state.addImage ...), so a repeat skips what is done;
 *  - a write whose answer was lost is never repeated blindly: the platform is read first;
 *  - nothing that is not ours is deleted, an unknown lot is not overwritten, and a change made on the platform is not
 *    silently replaced - those stop the lot with a "conflict" until a person explicitly allows it.
 */

export interface ImageRow {
  id: string;
  sourceKey: string;
  fingerprint: string;
  inventoryItemId: string | null;
  contentHash: string | null;
  position: number;
  isMain: boolean;
  uploadedFile: string | null;
  attachBefore: string[] | null;
  remoteName: string | null;
  /** UPLOADED | ATTACHING | ATTACHED | RETIRED */
  status: string;
}

export interface LotState {
  externalId: string | null;
  createStartedAt: Date | null;
  baseline: Baseline | null;
  /** every picture row that is not RETIRED */
  images: ImageRow[];
}

export interface LotStore {
  save(patch: { externalId?: string | null; createStartedAt?: Date | null; baseline?: Baseline | null }): Promise<void>;
  addImage(row: Omit<ImageRow, "id">): Promise<ImageRow>;
  updateImage(id: string, patch: Partial<ImageRow>): Promise<void>;
}

export interface Approvals {
  /** delete from the platform pictures that WE uploaded and AVOT no longer publishes */
  removeImages?: boolean;
  /** replace what was changed on the platform since our last synchronization */
  overwriteRemote?: boolean;
  /** AVOT lot ids that may take over an unknown platform lot with the same number */
  adoptExisting?: string[];
  /** write to a sale that is already published to the public */
  publishedSale?: boolean;
}

export interface Conflict {
  kind: "unknown_lot" | "duplicate_index" | "remote_changed" | "remote_missing" | "remove_images" | "uncertain";
  message: string;
  changes?: RemoteChange[];
  externalId?: string;
}

export interface ExecuteInput {
  platform: SalesPlatform;
  saleId: string;
  payload: LotPayload;
  state: LotState;
  store: LotStore;
  approvals: Approvals;
  /** the sale's lots; `fresh` re-reads them */
  listLots(fresh?: boolean): Promise<RemoteLot[]>;
  /** platform lot ids that belong to OTHER active AVOT lots of this sale (they may be waiting to be renumbered) */
  otherMapped: Set<string>;
  /** the JPEG to send for a picture of the payload */
  render(ref: PictureRef): Promise<Buffer>;
  /** asked for a lot whose books have no tags while the item has none either; absent = tags are not touched */
  chooseTags?: () => Promise<string[]>;
  /** AVOT hid this item when the lot left the catalog: show it again */
  unhide?: boolean;
  onImages?(done: number, total: number): Promise<void> | void;
}

export type ExecuteResult =
  | { outcome: "conflict"; conflict: Conflict; log: string[] }
  | { outcome: "done" | "unverified"; action: "CREATE" | "UPDATE" | "NOOP"; externalId: string; verification: Verification; baseline: Baseline; log: string[] };

const key = (k: string, f: string) => `${k}|${f}`;

export async function executeLot(i: ExecuteInput): Promise<ExecuteResult> {
  const { platform, saleId, payload, state, store, approvals } = i;
  const log: string[] = [];
  const note = (m: string) => log.push(`${new Date().toISOString()} ${m}`);
  const conflict = (c: Conflict): ExecuteResult => {
    note(`נעצר: ${c.message}`);
    return { outcome: "conflict", conflict: c, log };
  };
  const managed = Object.keys(payload.fields);
  const read = async (id: string) => {
    const lot = await platform.getLot(saleId, id, payload.fields.itemIndex);
    if (!lot) throw new PlatformError("contract", "הפריט שנשמר לא נמצא בקריאה חוזרת", { operation: "getLot" });
    return lot;
  };

  // A lot of several books is CREATED with its first inventory number only and gets the whole list by the update that follows. The
  // platform created a lot whose list was 258 characters long half-way (no catalog type: no picture could ever be attached to it),
  // while lots created with one number - and lots updated to a longer list afterwards - were always fine.
  const fullNumbers = String(payload.fields.internalCatalogNumber ?? "");
  const createNumbers = fullNumbers.includes(",") ? fullNumbers.split(",")[0]!.trim() : fullNumbers;
  /** our own create whose answer was lost: same headline and the same inventory numbers (needs the create mark) */
  const isOurs = (lot: RemoteLot) => {
    // the headline: in the title field, or (when that one is sent empty) at the top of the description
    const sameHeadline = payload.fields.mainLangName
      ? sameValue("mainLangName", lot.fields.mainLangName, payload.fields.mainLangName)
      : !lot.fields.mainLangName && looselySame("mainLangDesc", lot.fields.mainLangDesc, payload.fields.mainLangDesc);
    return !!state.createStartedAt && sameHeadline && (!("internalCatalogNumber" in lot.fields) || sameValue("internalCatalogNumber", lot.fields.internalCatalogNumber, payload.fields.internalCatalogNumber) || sameValue("internalCatalogNumber", lot.fields.internalCatalogNumber, createNumbers));
  };
  /** the managed fields that differ between the platform's lot and the payload (the seller has its own request) */
  const differs = (lot: RemoteLot) => managed.some((f) => f !== "sellerId" && (f in lot.fields ? !sameValue(f, lot.fields[f], payload.fields[f]) : payload.fields[f] !== ""));
  /** a write whose answer could not be read: the platform may well have done it */
  const unreadable = (err: unknown) => err instanceof PlatformError && !!err.opts.outcomeUnknown && (err.kind === "contract" || err.kind === "temporary");

  /* 1. which lot on the platform is this */
  let remote: RemoteLot | null = null;
  let adopted = false;
  if (state.externalId) {
    remote = await platform.getLot(saleId, state.externalId, payload.fields.itemIndex);
    if (!remote) {
      if (!approvals.overwriteRemote) return conflict({ kind: "remote_missing", message: "הפריט שסונכרן בעבר כבר לא קיים בביטספיריט", externalId: state.externalId });
      note("הפריט לא קיים עוד בביטספיריט; נוצר מחדש באישור");
      for (const img of state.images) await store.updateImage(img.id, { status: "RETIRED" });
      state.images = [];
      state.externalId = null;
      state.baseline = null;
      await store.save({ externalId: null, baseline: null });
    }
  }
  if (!state.externalId) {
    const sameIndex = (await i.listLots(!!state.createStartedAt)).filter((l) => sameValue("itemIndex", l.itemIndex, payload.fields.itemIndex) && !i.otherMapped.has(l.id));
    if (sameIndex.length > 1) return conflict({ kind: "duplicate_index", message: `יש בביטספיריט ${sameIndex.length} פריטים עם המספר ${payload.fields.itemIndex}. יש לטפל בכך בביטספיריט.` });
    const found = sameIndex[0];
    if (found) {
      const lot = await read(found.id);
      const ours = isOurs(lot);
      if (!ours && !approvals.adoptExisting?.includes(payload.lotId)) {
        return conflict({ kind: state.createStartedAt ? "uncertain" : "unknown_lot", message: `בביטספיריט כבר יש פריט מספר ${payload.fields.itemIndex} שלא נוצר מאבות: "${String(lot.fields.mainLangName ?? "").slice(0, 80)}"`, externalId: lot.id });
      }
      note(ours ? "נמצא הפריט שנוצר בניסיון הקודם; לא נוצר שוב" : "פריט קיים אומץ באישור");
      remote = lot;
      adopted = true;
      state.externalId = lot.id;
      state.createStartedAt = null;
      await store.save({ externalId: lot.id, createStartedAt: null });
    }
  }

  /* 2. an attach whose answer was lost: is the picture there? */
  for (const img of state.images.filter((x) => x.status === "ATTACHING")) {
    if (!remote || remote.images === null) return conflict({ kind: "uncertain", message: "לא ניתן לדעת אם תמונה צורפה לפריט (רשימת התמונות לא זמינה). יש לבדוק בביטספיריט." });
    const known = new Set([...(img.attachBefore ?? []), ...state.images.map((x) => x.remoteName).filter(Boolean)]);
    const fresh = remote.images.filter((n) => !known.has(n));
    if (fresh.length > 1) return conflict({ kind: "uncertain", message: "נוספו לפריט כמה תמונות שלא ניתן לזהות. יש לבדוק בביטספיריט." });
    if (fresh.length === 1) {
      Object.assign(img, { status: "ATTACHED", remoteName: fresh[0] });
      note(`התמונה כבר צורפה בניסיון הקודם (${fresh[0]})`);
    } else Object.assign(img, { status: "UPLOADED" });
    await store.updateImage(img.id, { status: img.status, remoteName: img.remoteName });
    if (state.baseline?.images && img.remoteName) {
      state.baseline.images = [...state.baseline.images, img.remoteName];
      await store.save({ baseline: state.baseline });
    }
  }

  /* 3. changed on the platform since our last work */
  if (remote && state.baseline && !adopted) {
    // a picture we attached just before an interruption is ours, not a change made on the platform
    const mine = state.images.filter((x) => x.status === "ATTACHED" && x.remoteName).map((x) => x.remoteName!);
    if (state.baseline.images) state.baseline.images = [...state.baseline.images, ...mine.filter((n) => !state.baseline!.images!.includes(n))];
    // the number is AVOT's to decide, and the platform itself shifts the numbers of the lots a move passes: a number that is
    // not where we left it is no sign that somebody edited the lot (a number held by another lot is stopped just below)
    const changes = remoteChanges(state.baseline, remote, payload.fields).filter((c) => c.field !== "itemIndex");
    if (changes.length && !approvals.overwriteRemote) return conflict({ kind: "remote_changed", message: `הפריט שונה ישירות בביטספיריט: ${changes.map((c) => c.label).join(", ")}`, changes, externalId: remote.id });
    if (changes.length) note(`שינויים שבוצעו בביטספיריט מוחלפים באישור: ${changes.map((c) => c.label).join(", ")}`);
  }

  // a new number (lots were merged or removed in AVOT) that a leftover platform lot still holds: stop before doubling it
  if (remote && !sameValue("itemIndex", remote.itemIndex, payload.fields.itemIndex)) {
    const taken = (await i.listLots(true)).find((l) => l.id !== remote!.id && !i.otherMapped.has(l.id) && sameValue("itemIndex", l.itemIndex, payload.fields.itemIndex));
    if (taken) return conflict({ kind: "duplicate_index", message: `המספר ${payload.fields.itemIndex} תפוס בביטספיריט על ידי פריט אחר (למשל לוט שאוחד או נמחק באבות). יש להוציא אותו שם, ואז לנסות שוב.`, externalId: taken.id });
  }

  /* 4. what happens to the pictures - decided before anything is written */
  const wanted = new Set(payload.images.map((p) => key(p.key, p.fingerprint)));
  if (remote?.images) {
    for (const img of state.images.filter((x) => x.status === "ATTACHED" && x.remoteName && !remote!.images!.includes(x.remoteName))) {
      note(`התמונה ${img.remoteName} נמחקה בביטספיריט; תועלה מחדש`);
      await store.updateImage(img.id, { status: "RETIRED" });
      img.status = "RETIRED";
    }
    state.images = state.images.filter((x) => x.status !== "RETIRED");
  }
  const obsolete = state.images.filter((x) => !wanted.has(key(x.sourceKey, x.fingerprint)));
  const toRemove = obsolete.filter((x) => x.status === "ATTACHED" && x.remoteName);
  if (toRemove.length && !approvals.removeImages) {
    return conflict({ kind: "remove_images", message: `העדכון ימחק מביטספיריט ${toRemove.length} תמונות שהוחלפו או הוסרו באבות. נדרש אישור.`, externalId: remote?.id });
  }

  /* 5. the fields */
  let action: "CREATE" | "UPDATE" | "NOOP" = "NOOP";
  if (!remote) {
    state.createStartedAt = new Date();
    await store.save({ createStartedAt: state.createStartedAt });
    let id: string;
    try {
      // a new item takes the books' tags with it; no separate request
      const first = createNumbers === fullNumbers ? payload.fields : { ...payload.fields, internalCatalogNumber: createNumbers };
      id = await platform.saveLot(saleId, payload.tags.length ? { ...first, tags: payload.tags.join(",") } : first, null);
    } catch (err) {
      // a definite refusal created nothing; an unknown outcome keeps the mark, so the next attempt looks first
      if (err instanceof PlatformError && !err.opts.outcomeUnknown) await store.save({ createStartedAt: null });
      // the answer could not be read, but the platform may have created the item: look NOW, here, instead of failing the lot and
      // waiting for the next run (the item is taken only when it is exactly ours: same number, headline and inventory numbers)
      let created: RemoteLot | null = null;
      if (unreadable(err)) {
        try {
          const same = (await i.listLots(true)).filter((l) => sameValue("itemIndex", l.itemIndex, payload.fields.itemIndex) && !i.otherMapped.has(l.id));
          if (same.length === 1) {
            const lot = await read(same[0]!.id);
            if (isOurs(lot)) created = lot;
          }
        } catch {
          created = null;
        }
      }
      if (!created) throw err;
      note(`הפריט נוצר בביטספיריט (${created.id}) אף ש${(err as PlatformError).message}; נמצא ונמשך`);
      id = created.id;
    }
    state.externalId = id;
    state.createStartedAt = null;
    await store.save({ externalId: id, createStartedAt: null });
    action = "CREATE";
    note(`נוצר פריט ${id}`);
    remote = await read(id);
    await i.listLots(true);
  }
  // (a lot just created with its first number only is brought to the whole list here)
  if (remote && ((i.unhide && action !== "CREATE") || differs(remote))) {
    // (the seller is not one of these: it has its own request, below, and a lot whose only change is its seller is not saved again)
    try {
      await platform.saveLot(saleId, i.unhide ? { isHidden: "false", ...payload.fields } : payload.fields, remote);
    } catch (err) {
      // the answer could not be read: if the lot now holds the wanted values, the save did happen
      let now: RemoteLot | null = null;
      if (unreadable(err)) now = await read(remote.id).catch(() => null);
      if (!now || differs(now) || (i.unhide && String(now.fields.isHidden ?? "") === "true")) throw err;
      note(`שדות הפריט עודכנו אף ש${(err as PlatformError).message}; הערכים בביטספיריט תואמים`);
    }
    if (action === "NOOP") action = "UPDATE";
    note("שדות הפריט עודכנו");
    remote = await read(remote.id);
  }
  const wantedSeller = payload.fields.sellerId;
  if (wantedSeller && String(remote.fields.sellerId ?? "") !== wantedSeller) {
    await platform.setSeller(remote.id, wantedSeller);
    note("הפריט שויך למוכר");
    if (action === "NOOP") action = "UPDATE";
    remote = await read(remote.id);
  }
  const lotId = remote.id;
  const remember = async () => {
    state.baseline = baselineOf(remote!, managed);
    await store.save({ baseline: state.baseline });
  };
  await remember();

  /* 6. upload and attach what is missing, one picture at a time (each name is then certain) */
  const byKey = new Map(state.images.map((x) => [key(x.sourceKey, x.fingerprint), x]));
  let done = payload.images.filter((p) => byKey.get(key(p.key, p.fingerprint))?.status === "ATTACHED").length;
  await i.onImages?.(done, payload.images.length);
  for (const [position, ref] of payload.images.entries()) {
    let row = byKey.get(key(ref.key, ref.fingerprint));
    if (row?.status === "ATTACHED") continue;
    if (!row) {
      const bytes = await i.render(ref);
      const uploaded = await platform.uploadImage(`lot-${payload.lotNumber}-${String(position + 1).padStart(3, "0")}.jpg`, bytes);
      row = await store.addImage({ sourceKey: ref.key, fingerprint: ref.fingerprint, inventoryItemId: ref.inventoryItemId, contentHash: createHash("sha256").update(bytes).digest("hex"), position, isMain: position === 0, uploadedFile: uploaded, attachBefore: null, remoteName: null, status: "UPLOADED" });
      state.images.push(row);
      byKey.set(key(ref.key, ref.fingerprint), row);
    }
    row.attachBefore = remote.images ?? [];
    row.status = "ATTACHING";
    await store.updateImage(row.id, { status: "ATTACHING", attachBefore: row.attachBefore });
    let names: string[];
    try {
      names = await platform.attachImage(lotId, row.uploadedFile!);
    } catch (err) {
      if (err instanceof PlatformError && !err.opts.outcomeUnknown) {
        // refused (e.g. the temporary file is gone): upload it again next time
        await store.updateImage(row.id, { status: err.kind === "rejected" ? "RETIRED" : "UPLOADED" });
      }
      throw err;
    }
    if (names.length !== 1) throw new PlatformError("contract", `צירוף תמונה אחת החזיר ${names.length} שמות`, { operation: "attachImage", outcomeUnknown: true });
    row.status = "ATTACHED";
    row.remoteName = names[0]!;
    await store.updateImage(row.id, { status: "ATTACHED", remoteName: row.remoteName });
    remote.images = [...(remote.images ?? []), row.remoteName];
    await remember();
    if (action === "NOOP") action = "UPDATE";
    await i.onImages?.(++done, payload.images.length);
  }

  /** removals and moves change the list in ways an interruption can leave half done: until finished, its order is not a reference */
  const unsettle = async () => {
    if (!state.baseline?.images) return;
    state.baseline = { ...state.baseline, images: null };
    await store.save({ baseline: state.baseline });
  };

  /* 7. approved removals (after the new pictures are there, so the lot is never left without any) */
  for (const img of obsolete) {
    if (img.status === "ATTACHED" && img.remoteName && remote.images?.includes(img.remoteName)) {
      await unsettle();
      await platform.removeImage(lotId, img.remoteName);
      remote.images = remote.images.filter((n) => n !== img.remoteName);
      note(`נמחקה תמונה ${img.remoteName} (הוחלפה או הוסרה באבות)`);
      if (action === "NOOP") action = "UPDATE";
    }
    await store.updateImage(img.id, { status: "RETIRED" });
  }
  state.images = state.images.filter((x) => !obsolete.includes(x));

  /* 8. order */
  const rows = payload.images.map((p) => byKey.get(key(p.key, p.fingerprint))!);
  const names = rows.map((r) => r.remoteName!);
  remote = await read(lotId);
  if (remote.images) {
    const current = [...remote.images];
    for (const [index, name] of names.entries()) {
      if (current[index] === name) continue;
      const from = current.indexOf(name);
      if (from < 0) break; // verification reports the missing picture
      await unsettle();
      await platform.moveImage(lotId, name, index);
      current.splice(from, 1);
      current.splice(index, 0, name);
      if (action === "NOOP") action = "UPDATE";
      note(`תמונה ${name} הועברה למקום ${index + 1}`);
    }
  }
  for (const [position, row] of rows.entries()) {
    if (row.position !== position || row.isMain !== (position === 0)) await store.updateImage(row.id, { position, isMain: position === 0 });
  }

  /* 9. tags */
  const extra: Check[] = [];
  // an AI choice only fills an item that has none of the platform's tags (what was chosen there stays); a person's
  // choice in AVOT replaces what is there
  const there = remote.fields.tags;
  if (i.chooseTags && (payload.tagsManual || !hasPlatformTags(there))) {
    const tags = payload.tags.length ? payload.tags : await i.chooseTags();
    const same = tagList(there).sort().join() === [...tags].sort().join();
    if (tags.length && !same) {
      try {
        // saved with the item, as the console does: that REPLACES them (the separate tags action added to what was there)
        await platform.saveLot(saleId, { tags: tags.join(",") }, remote);
        note(`נבחרו תגיות: ${tags.join(", ")}`);
        if (action === "NOOP") action = "UPDATE";
      } catch (err) {
        // a refused tag does not hold the item back
        if (!(err instanceof PlatformError) || err.kind !== "rejected") throw err;
        note(`התגיות לא נשמרו: ${err.message}`);
      }
    }
  }

  /* 10. read back and verify */
  remote = await read(lotId);
  // money is paid by it: a seller that cannot be read back is not "verified"
  if (wantedSeller && String(remote.fields.sellerId ?? "") !== wantedSeller) extra.push({ field: "seller", label: "שיוך המוכר", result: "mismatch" });
  const index = (await i.listLots(true)).filter((l) => sameValue("itemIndex", l.itemIndex, payload.fields.itemIndex) && !i.otherMapped.has(l.id));
  const alone = index.length === 1 && index[0]!.id === lotId;
  extra.push(alone ? { field: "unique", label: "מספר לוט ייחודי", result: "ok" } : { field: "unique", label: `מספר ${payload.fields.itemIndex} תפוס גם בפריט נוסף בביטספיריט`, result: "mismatch", actual: `${index.length} פריטים` });
  await remember();
  const verification = verifyLot(payload, remote, names, extra);
  note(verification.ok ? "אומת בקריאה חוזרת" : "האימות נכשל");
  return { outcome: verification.ok ? "done" : "unverified", action, externalId: lotId, verification, baseline: state.baseline!, log };
}
