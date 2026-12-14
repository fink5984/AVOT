"use client";

import { useEffect, useRef, useState } from "react";
import { Eraser, Paintbrush, Undo2 } from "lucide-react";
import type { ManualEdits } from "@avot/shared";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api";
import type { AssetDto } from "@/server/services/asset-dto";

type Strokes = NonNullable<ManualEdits["strokes"]>;

const WORK = 1100;

/**
 * Correction of an object photo's cut-out. The screen shows the original with the model's mask (green screen photos
 * have their own editor); saving sends only the brush marks, and the server redraws from the untouched original.
 */
export function MaskEditorDialog({ asset, onClose, onSaved }: { asset: AssetDto | null; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [strokes, setStrokes] = useState<Strokes>([]);
  const [mode, setMode] = useState<"erase" | "keep">("erase");
  const [brush, setBrush] = useState(0.015);
  const [layers, setLayers] = useState<{ photo: ImageData; alpha: Uint8ClampedArray } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);
  const canvas = useRef<HTMLCanvasElement>(null);
  const draft = useRef<[number, number][] | null>(null);
  const assetId = asset?.id;
  const rotation = asset?.processed?.settings?.rotation ?? 0;

  useEffect(() => {
    if (!asset) return;
    setStrokes(asset.processed?.edits?.strokes ?? []);
    setMode("erase");
    setLayers(null);
    setError(null);
    let dead = false;
    const load = (src: string) =>
      new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = reject;
        el.src = src;
      });
    Promise.all([load(`/api/assets/${asset.id}/edit-source?rotation=${rotation}&long=${WORK}`), load(`/api/assets/${asset.id}/mask`)])
      .then(([photo, mask]) => {
        if (dead) return;
        const w = photo.naturalWidth;
        const h = photo.naturalHeight;
        const c = document.createElement("canvas");
        c.width = w;
        c.height = h;
        const ctx = c.getContext("2d", { willReadFrequently: true })!;
        ctx.drawImage(photo, 0, 0, w, h);
        const pixels = ctx.getImageData(0, 0, w, h);
        ctx.drawImage(mask, 0, 0, w, h);
        const m = ctx.getImageData(0, 0, w, h).data;
        const alpha = new Uint8ClampedArray(w * h);
        for (let i = 0; i < alpha.length; i++) alpha[i] = m[i * 4]!;
        setLayers({ photo: pixels, alpha });
      })
      .catch(() => !dead && setError("החיתוך עוד לא מוכן. המתינו שיסתיים ופתחו שוב."));
    return () => {
      dead = true;
    };
    // another photo opened; refreshes of the same one must not reset the marks
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assetId, rotation]);

  useEffect(() => {
    const c = canvas.current;
    if (!c || !layers) return;
    const { photo, alpha } = layers;
    const { width: w, height: h } = photo;
    c.width = w;
    c.height = h;
    const ctx = c.getContext("2d", { willReadFrequently: true })!;
    // the brush marks, painted on their own layer: red = erase, green = keep
    const marks = document.createElement("canvas");
    marks.width = w;
    marks.height = h;
    const mctx = marks.getContext("2d", { willReadFrequently: true })!;
    const all = draft.current ? [...strokes, { mode, r: brush, pts: draft.current }] : strokes;
    for (const s of all) {
      mctx.lineCap = mctx.lineJoin = "round";
      mctx.lineWidth = Math.max(2, s.r * Math.max(w, h) * 2);
      mctx.strokeStyle = s.mode === "erase" ? "#f00" : "#0f0";
      mctx.beginPath();
      s.pts.forEach(([x, y], k) => (k ? mctx.lineTo(x * w, y * h) : mctx.moveTo(x * w, y * h)));
      if (s.pts.length === 1) mctx.lineTo(s.pts[0]![0] * w + 0.01, s.pts[0]![1] * h);
      mctx.stroke();
    }
    const m = mctx.getImageData(0, 0, w, h).data;
    const out = ctx.createImageData(w, h);
    for (let i = 0; i < w * h; i++) {
      const p = i * 4;
      const a = m[p + 3]! > 127 ? (m[p]! > m[p + 1]! ? 0 : 1) : alpha[i]! / 255;
      // what will be removed stays faintly visible, so it can be brought back
      const show = 0.3 + 0.7 * a;
      const tint = [255, 70, 170];
      for (let k = 0; k < 3; k++) out.data[p + k] = photo.data[p + k]! * show + tint[k]! * (1 - show);
      out.data[p + 3] = 255;
    }
    ctx.putImageData(out, 0, 0);
  }, [layers, strokes, tick, brush, mode]);

  const pos = (e: React.PointerEvent): [number, number] => {
    const r = canvas.current!.getBoundingClientRect();
    return [Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (e.clientY - r.top) / r.height))];
  };
  const up = () => {
    const pts = draft.current;
    draft.current = null;
    if (pts?.length) {
      const step = Math.max(1, Math.ceil(pts.length / 400));
      setStrokes((s) => [...s, { mode, r: brush, pts: pts.filter((_, i) => i % step === 0 || i === pts.length - 1) }].slice(-300));
    }
  };

  const send = async (json: object, done: string) => {
    if (!asset) return;
    setBusy(true);
    try {
      await api(`/api/assets/${asset.id}/process`, { method: "POST", json });
      toast.success(done);
      onSaved();
      onClose();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const restore = () => {
    if ((asset?.processed?.edits?.strokes?.length ?? 0) > 0 && !window.confirm("לתמונה יש תיקוני מברשת. חזרה למקור תמחק אותם. להמשיך?")) return;
    void send({ restore: true, discardEdits: true }, "הוחזרה תמונת המקור");
  };

  return (
    <Dialog open={!!asset} onClose={onClose} title="תיקון חיתוך" width="xl">
      {asset && (
        <div className="space-y-3 text-[13.5px]">
          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="sm" variant={mode === "erase" ? "primary" : "secondary"} aria-pressed={mode === "erase"} icon={<Eraser />} onClick={() => setMode("erase")}>
              מחיקת רקע שנשאר
            </Button>
            <Button size="sm" variant={mode === "keep" ? "primary" : "secondary"} aria-pressed={mode === "keep"} icon={<Paintbrush />} onClick={() => setMode("keep")}>
              החזרת חלק מהפריט
            </Button>
            <label className="ms-2 flex items-center gap-2 text-[12.5px] text-muted">
              מברשת
              <input type="range" min={0.003} max={0.06} step={0.001} value={brush} onChange={(e) => setBrush(Number(e.target.value))} className="w-28 accent-[var(--color-ink)]" dir="ltr" aria-label="גודל מברשת" />
            </label>
            <Button size="sm" className="ms-auto" icon={<Undo2 />} disabled={!strokes.length} onClick={() => setStrokes((s) => s.slice(0, -1))}>
              ביטול
            </Button>
          </div>
          <div className="flex max-h-[62vh] min-h-[240px] items-center justify-center overflow-auto rounded-lg bg-stone">
            {error ? (
              <p className="p-8 text-danger">{error}</p>
            ) : !layers ? (
              <p className="p-8 text-muted">טוען…</p>
            ) : (
              <canvas
                ref={canvas}
                className="max-h-[62vh] w-auto max-w-full cursor-cell touch-none select-none"
                data-testid="mask-canvas"
                onPointerDown={(e) => {
                  (e.target as HTMLElement).setPointerCapture(e.pointerId);
                  draft.current = [pos(e)];
                  setTick((n) => n + 1);
                }}
                onPointerMove={(e) => {
                  if (!draft.current) return;
                  draft.current.push(pos(e));
                  setTick((n) => n + 1);
                }}
                onPointerUp={up}
                onPointerCancel={up}
              />
            )}
          </div>
          <p className="text-[12.5px] text-muted">החלקים הוורודים יוסרו. אחרי השמירה התמונה מתעדכנת תוך כמה שניות.</p>
        </div>
      )}
      <div className="mt-5 flex flex-wrap gap-2">
        <Button variant="primary" loading={busy} disabled={!layers} onClick={() => send({ edits: { strokes, crop: null } }, "התיקון נשמר, התמונה מתעדכנת")}>
          שמירה
        </Button>
        <Button onClick={onClose} disabled={busy}>
          ביטול
        </Button>
        <Button variant="danger" className="ms-auto" disabled={busy} onClick={restore}>
          חזרה לתמונת המקור
        </Button>
      </div>
    </Dialog>
  );
}
