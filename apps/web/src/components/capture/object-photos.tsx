"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowRight, Camera, Check, Eraser, FolderOpen, Loader2 } from "lucide-react";
import { DEFAULT_PROCESSING, type ProcessingSettings } from "@avot/shared";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { outbox, sha256Hex } from "@/lib/capture/outbox";
import { uploader } from "@/lib/capture/uploader";
import { t } from "@/i18n";
import { MaskEditorDialog } from "./mask-editor";
import { NewBookDialog } from "./new-book-dialog";
import type { AssetDto } from "@/server/services/asset-dto";

const ACCEPT = "image/jpeg,image/png,image/webp";
/** phone photos are turned by their own EXIF, unlike the overhead camera of books */
const SETTINGS: ProcessingSettings = { ...DEFAULT_PROCESSING, method: "object", rotation: 0, autoDeskew: false, marginPct: 5 };

interface Target {
  id: string;
  catalogId: string;
  /** null = an inventory book outside a catalog */
  catalogLabel: string | null;
  itemId: string;
  number: string;
  title: string;
  backHref: string;
}

function stateOf(a: AssetDto): { label: string; tone: "wait" | "busy" | "done" | "bad" } {
  if (a.uploadStatus !== "VERIFIED") return { label: "מעלה…", tone: "busy" };
  if (!a.processed) return { label: "תמונה רגילה (בלי הסרת רקע)", tone: "wait" };
  if (a.processed.held) return { label: "ממתינה לסיום פריט", tone: "wait" };
  if (a.processed.state === "DONE") return { label: "מעובדת", tone: "done" };
  if (a.processed.state === "FAILED") return { label: "העיבוד נכשל", tone: "bad" };
  if (a.processed.state === "NEEDS_REVIEW") return { label: "לבדיקה", tone: "bad" };
  return { label: "בעיבוד…", tone: "busy" };
}

/**
 * Photos of an object (silver, Judaica): chosen from a folder, dragged in or taken with the phone. They are only
 * uploaded; the background is removed after "finish item". Books keep the camera screen.
 */
export function ObjectPhotos({
  userId,
  target,
  initialAssets,
  completeStatus,
  perms,
}: {
  userId: string;
  target: Target;
  initialAssets: AssetDto[];
  completeStatus: "COMPLETED" | "PENDING_REVIEW";
  perms: { organize: boolean; finish: boolean; create: boolean };
}) {
  const toast = useToast();
  const router = useRouter();
  const [assets, setAssets] = useState(initialAssets);
  const [uploading, setUploading] = useState(0);
  const [dropping, setDropping] = useState(false);
  const [busy, setBusy] = useState(false);
  const [newItem, setNewItem] = useState(false);
  const [fix, setFix] = useState<AssetDto | null>(null);
  // one key per finish: a retry after a lost answer does not print a second label
  const opId = useRef(crypto.randomUUID());

  const refresh = useCallback(async () => {
    const [r, entries] = await Promise.all([api<{ assets: AssetDto[] }>(`/api/lots/${target.id}/assets`), outbox.all(userId)]);
    setAssets(r.assets);
    setUploading(entries.filter((e) => e.lotId === target.id).length);
  }, [target.id, userId]);

  const waiting = assets.filter((a) => a.processed?.held).length;
  const working = assets.some((a) => stateOf(a).tone === "busy");

  useEffect(() => {
    void refresh().catch(() => undefined);
    uploader.kick();
  }, [refresh]);
  useEffect(() => {
    if (!uploading && !working) return;
    const id = setInterval(() => void refresh().catch(() => undefined), 3000);
    return () => clearInterval(id);
  }, [uploading, working, refresh]);

  async function add(list: FileList | File[] | null) {
    const files = [...(list ?? [])];
    if (!files.length) return;
    const images = files.filter((f) => ACCEPT.split(",").includes(f.type));
    if (images.length < files.length) toast.warning("רק קובצי JPEG, PNG או WebP נתמכים. השאר דולגו.");
    images.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    const now = Date.now();
    for (const [i, f] of images.entries()) {
      try {
        const bmp = await createImageBitmap(f);
        const size = { width: bmp.width, height: bmp.height };
        bmp.close();
        await outbox.put({
          captureId: crypto.randomUUID(),
          userId,
          lotId: target.id,
          catalogId: target.catalogId,
          category: "EXTERIOR",
          lotLabel: target.number,
          source: "IMPORT",
          capturedAt: new Date(f.lastModified || now).toISOString(),
          exif: { importedFrom: f.name },
          processing: SETTINGS,
          files: [{ role: "PRIMARY", blob: f, mimeType: f.type, filename: f.name, sizeBytes: f.size, sha256: await sha256Hex(f), ...size }],
          stage: "SAVED_LOCAL",
          attempts: 0,
          nextAttemptAt: 0,
          createdAt: now + i,
        });
        setUploading((n) => n + 1);
      } catch (err) {
        toast.error(`לא ניתן להוסיף את ${f.name}`, { detail: errorMessage(err) });
      }
    }
    uploader.kick();
    void refresh().catch(() => undefined);
  }

  /** cutting starts, the book's photography is marked done and its label is queued */
  async function finish() {
    await api(`/api/lots/${target.id}/release-objects`, { method: "POST" });
    if (perms.finish) await api(`/api/lots/${target.id}/finish-capture`, { method: "POST", json: { status: completeStatus, opId: opId.current } });
    await refresh();
  }

  async function onFinish() {
    setBusy(true);
    try {
      await finish();
      toast.success("הפריט הסתיים. התמונות בעיבוד ברקע.");
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const count = (tone: string) => assets.filter((a) => stateOf(a).tone === tone).length;

  return (
    <div
      className="min-h-dvh bg-paper"
      onDragOver={(e) => {
        e.preventDefault();
        setDropping(true);
      }}
      onDragLeave={(e) => e.currentTarget === e.target && setDropping(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDropping(false);
        void add(e.dataTransfer.files);
      }}
      data-testid="object-photos"
    >
      <header className="flex flex-wrap items-center gap-3 border-b border-rule px-4 py-3">
        <Link href={target.backHref} className="flex items-center gap-1.5 text-[13px] text-muted hover:text-ink">
          <ArrowRight className="size-4" />
          למסך הפריט
        </Link>
        <div className="min-w-0 flex-1 truncate">
          <span className="num font-mono font-semibold">{target.number}</span> · <span className="font-semibold">{target.title}</span>
          <span className="ms-2 text-[13px] text-muted">תמונות חפצים</span>
        </div>
        <Link href={`/capture/${target.id}`} className="text-[13px] text-muted underline hover:text-ink">
          למסך צילום ספרים
        </Link>
      </header>

      <div className="mx-auto max-w-5xl space-y-5 px-4 py-6">
        <div className={cn("rounded-xl border-2 border-dashed px-4 py-8 text-center", dropping ? "border-ink bg-stone" : "border-rule-strong")}>
          <p className="mb-3 text-[14px] text-ink-2">גררו לכאן תמונות, או:</p>
          <div className="flex flex-wrap justify-center gap-2">
            <label className="inline-flex h-10 cursor-pointer items-center gap-2 rounded-md bg-ink px-4 text-[14px] font-semibold text-paper">
              <FolderOpen className="size-4" />
              בחירה מתיקייה
              <input type="file" multiple accept={ACCEPT} className="sr-only" data-testid="object-files" onChange={(e) => (void add(e.target.files), (e.target.value = ""))} />
            </label>
            <label className="inline-flex h-10 cursor-pointer items-center gap-2 rounded-md border border-rule-strong bg-paper px-4 text-[14px] font-semibold">
              <Camera className="size-4" />
              צילום בטלפון
              <input type="file" accept="image/*" capture="environment" className="sr-only" onChange={(e) => (void add(e.target.files), (e.target.value = ""))} />
            </label>
          </div>
          <p className="mt-3 text-[12.5px] text-muted">הסרת הרקע מתחילה רק אחרי "סיום פריט".</p>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-[13px]">
          <span className="font-semibold">{assets.length} תמונות</span>
          {uploading > 0 && <span className="text-warn">{uploading} בהעלאה</span>}
          {waiting > 0 && <span className="text-muted">{waiting} ממתינות לסיום</span>}
          {count("busy") > 0 && <span className="text-muted">{count("busy")} בעיבוד</span>}
          {count("done") > 0 && <span className="text-ok">{count("done")} מעובדות</span>}
          {count("bad") > 0 && <span className="text-warn">{count("bad")} לבדיקה</span>}
          <div className="ms-auto flex gap-2">
            <Button variant="primary" icon={<Check />} loading={busy} disabled={uploading > 0 || !assets.length} onClick={onFinish}>
              סיום פריט
            </Button>
            {perms.create && (
              <Button disabled={uploading > 0 || busy} onClick={() => setNewItem(true)}>
                סיים וצור חדש
              </Button>
            )}
          </div>
        </div>

        <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
          {assets.map((a) => {
            const s = stateOf(a);
            const correctable = perms.organize && a.processed?.settings?.method === "object" && a.processed.state === "DONE";
            return (
              <li key={a.id} className="overflow-hidden rounded-lg bg-stone ring-1 ring-rule" data-testid="object-tile">
                <div className="flex aspect-square items-center justify-center bg-white">
                  {a.thumbUrl ? <img src={a.thumbUrl} alt="" className="size-full object-contain" /> : <Loader2 className="size-6 animate-spin text-muted" />}
                </div>
                <div className="flex items-center gap-1.5 px-2 py-1.5 text-[12.5px]">
                  {s.tone === "busy" && <Loader2 className="size-3.5 animate-spin" />}
                  <span className={cn("flex-1 truncate", s.tone === "done" ? "text-ok" : s.tone === "bad" ? "text-warn" : "text-muted")}>{s.label}</span>
                  {correctable && (
                    <Button size="sm" variant="ghost" icon={<Eraser />} onClick={() => setFix(a)}>
                      תיקון
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      </div>

      <MaskEditorDialog asset={fix} onClose={() => setFix(null)} onSaved={() => void refresh()} />
      <NewBookDialog
        open={newItem}
        onClose={() => setNewItem(false)}
        target={target.catalogLabel ? { kind: "catalog", catalogId: target.catalogId, catalogLabel: target.catalogLabel } : { kind: "inventory" }}
        finishing={{ label: target.number, statusLabel: t.lotStatus[completeStatus] }}
        waitDurable={async () => true}
        onFinish={finish}
        onCreated={(id) => router.push(`/capture/${id}/upload`)}
      />
    </div>
  );
}
