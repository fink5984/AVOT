"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Download, ImageOff, RefreshCw, RotateCcw, Sparkles } from "lucide-react";
import { Badge, type Tone } from "@/components/ui/badge";
import { Button, ButtonLink } from "@/components/ui/button";
import { Checkbox, Input, Select, Textarea } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";
import { ApiError, api, errorMessage } from "@/lib/api";
import { BADGE_CODES, BADGE_LABEL, type DesignCopy } from "@/server/design/types";
import type { DesignPlan } from "@/server/design/plan";
import type { DesignView } from "@/server/services/designs";

/*
 * The focused design editor of one book / lot, on the same engine that renders the final image: family, layout,
 * colours, pictures and their order, placement and size, close-ups, texts (only what the catalog text supports),
 * branding. The one AI action is "עיצוב מחדש עם AI" (a paid call, in the background); everything else is free.
 */

const PALETTE: Record<string, string> = { green: "ירוק", navy: "כחול", maroon: "בורדו", tobacco: "חום", charcoal: "פחם", petrol: "טורקיז כהה", plum: "חציל", olive: "זית", steel: "כחול אפור", brick: "טרקוטה" };
const TITLE_FONT: Record<string, string> = { frank900: "פרנק רוהל", noto900: "נוטו כבד", bona700: "בונה נובה", amatic: "כתוב ביד דק", gveret: "כתב יד", doodle: "צל מצויר", gold: "זהב", relief: "תבליט זהב", outline: "קו מתאר" };
const SUB_FONT: Record<string, string> = { bellefair: "בלפייר", david: "דוד", frank: "פרנק רוהל", noto: "נוטו", bonasc: "בונה נובה" };
const ARRANGEMENT: Record<string, string> = { hero: "תמונה מרכזית", bleed: "תמונה גדולה", elegant: "מרווחת", overlap: "חופפות", side: "זו לצד זו", bigsmall: "גדולה וקטנה", behind: "אחת מאחורי השנייה", stairs: "מדורגות באלכסון", fan: "מניפה", cascade: "מדורגות", heroPair: "ראשית ושתיים", pile: "ערימה עקומה", grid: "רשת", heroTrio: "ראשית ושלוש", spreadFan: "מניפה רחבה", collage: "קולאז׳", heroQuad: "ראשית וארבע" };
const SHAPE: Record<string, string> = { circle: "עגול", oval: "אובלי", rect: "מלבני" };
const CORNER: Record<string, string> = { "bottom-outer": "למטה בחוץ", "bottom-inner": "למטה בפנים", "top-outer": "למעלה בחוץ", "top-inner": "למעלה בפנים" };
const PROFILE: Record<string, string> = { bidspirit: "קטלוג 5:3 (3000×1800)", wide: "רחב 16:9", square: "ריבוע" };
const STATUS: Record<string, { label: string; tone: Tone }> = {
  PREVIEW: { label: "תצוגה מקדימה", tone: "neutral" },
  PENDING: { label: "מכין את התמונה...", tone: "info" },
  READY: { label: "מוכן לפרסום", tone: "green" },
  STALE: { label: "יש שינויים שעוד לא הופקו", tone: "warn" },
  BLOCKED: { label: "ממתין להתאמה", tone: "danger" },
  FAILED: { label: "הרינדור נכשל", tone: "danger" },
};
/** layouts of cut-out title pages */
const PAGE_LAYOUT: Record<string, string> = { pagesPair: "שני דפי שער", pagesStack: "דפי שער בערימה" };
const TEXT_FIELDS: [keyof DesignCopy, string][] = [["titleHe", "שם"], ["subtitleHe", "כותרת משנה"], ["authorHe", "מחבר"], ["placeHe", "מקום"], ["yearHe", "שנה עברית"], ["titleEn", "שם באנגלית"], ["placeEn", "מקום באנגלית"], ["yearEn", "שנה לועזית"], ["hookHe", "שורת הדגשה"], ["hookEn", "שורת הדגשה באנגלית"]];

export function DesignStudio({ url, initial, canEdit, onChanged, label, preparing, waiting }: { url: string; initial: DesignView; canEdit: boolean; onChanged?: () => void; label?: string; /** the approval is being worked on: the cover is on the way */ preparing?: boolean; /** what to say before the approval */ waiting?: string }) {
  const toast = useToast();
  const [view, setView] = useState(initial);
  const [plan, setPlan] = useState<DesignPlan | null>(initial.design?.plan ?? null);
  const [copy, setCopy] = useState<DesignCopy | null>(initial.design?.copy ?? null);
  const [busy, setBusy] = useState<string | null>(null);
  const [variant, setVariant] = useState<"regular" | "bidspirit">("regular");
  // big words that are only being looked at: nothing saved, nothing sent to the auction site until a person chooses them
  const [trying, setTrying] = useState<{ leadHe: string | null; leadEn: string | null; url: string; wideUrl: string; hash: string } | null>(null);
  // the variation being fetched after a click ("" is the one without big words)
  const [looking, setLooking] = useState<string | null>(null);
  const wanted = useRef<string | null>(null);
  // the picture on show has really arrived (a new one is dimmed with a note until it has)
  const [shownSrc, setShownSrc] = useState("");
  // every look is asked for once and kept: the page asks for all of them in the background when it opens, a click takes what is there
  type Look = { url: string; wideUrl: string; hash: string };
  const looks = useRef(new Map<string, Promise<Look>>());
  const lookOf = (o: { he: string | null; en: string | null }): Promise<Look> => {
    const key = o.he ?? "";
    let p = looks.current.get(key);
    if (!p) {
      p = api<{ tried: Look }>(url, { method: "POST", json: { action: "trylead", leadHe: o.he, leadEn: o.en } }).then((r) => {
        // the pictures are fetched by the browser now, so showing one is instant
        for (const src of [r.tried.url, r.tried.wideUrl]) new Image().src = src;
        return r.tried;
      });
      p.catch(() => looks.current.delete(key));
      looks.current.set(key, p);
    }
    return p;
  };
  const [editing, setEditing] = useState(false);

  // the screen looks at the server again every few seconds while something is being prepared: what a person changed and
  // has not saved yet stays, unless that part really changed on the server
  const server = useRef({ plan: JSON.stringify(initial.design?.plan ?? null), copy: JSON.stringify(initial.design?.copy ?? null) });
  const load = (v: DesignView, replace?: { plan?: boolean; copy?: boolean }) => {
    setView(v);
    const next = { plan: JSON.stringify(v.design?.plan ?? null), copy: JSON.stringify(v.design?.copy ?? null) };
    if (replace?.plan || next.plan !== server.current.plan) setPlan(v.design?.plan ?? null);
    if (replace?.copy || next.copy !== server.current.copy) setCopy(v.design?.copy ?? null);
    server.current = next;
  };
  useEffect(() => load(initial), [initial]);

  // a queued render finishes by itself: look again until it does
  const pending = view.design?.status === "PENDING";
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(() => void api<DesignView>(url).then((v) => load(v)).catch(() => undefined), 3000);
    return () => clearInterval(timer);
  }, [pending, url]);
  // an approved cover whose final picture is not there yet (made by the background work, a backfill or an automatic fix) is
  // looked at again for a couple of minutes, so the screen shows the finished cover and not the state it was opened in
  const waitingFinal = !!view.approved && !!view.design && !view.design.fresh && !view.design.plainChosen && !pending;
  useEffect(() => {
    if (!waitingFinal) return;
    let tries = 0;
    const timer = setInterval(() => {
      if (++tries > 40) return clearInterval(timer);
      void api<DesignView>(url).then((v) => load(v)).catch(() => undefined);
    }, 4000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waitingFinal, url]);

  const send = async (name: string, body: unknown, done?: string) => {
    setBusy(name);
    try {
      // saving a part (or going back to the AI's) shows what the server kept; the other part keeps its unsaved changes
      load(await api<DesignView>(url, { method: "POST", json: body }), { plan: name === "plan" || name === "reset", copy: name === "copy" || name === "reset" });
      if (done) toast.success(done);
      onChanged?.();
    } catch (e) {
      toast.error(errorMessage(e));
      // the change may have been made although its answer was lost: show what there is now
      if (e instanceof ApiError && e.code === "BAD_RESPONSE") await api<DesignView>(url).then((v) => load(v)).catch(() => undefined);
    } finally {
      setBusy(null);
    }
  };

  // the page asks for the other variations in the background; a new state of the design starts it again
  const lookVersion = `${view.design?.previewUrl ?? ""}|${view.design?.finalUrl ?? ""}|${view.design?.copy.leadHe ?? ""}|${view.design?.copy.leadsHash ?? ""}`;
  useEffect(() => {
    looks.current = new Map();
    const options = view.design?.copy.leadOptions ?? [];
    if (!canEdit || !view.approved || !view.design || options.length === 0) return;
    let live = true;
    const saved = view.design.copy.leadHe ?? null;
    void (async () => {
      for (const o of [{ he: null as string | null, en: null as string | null }, ...options].filter((x) => x.he !== saved)) {
        if (!live) return;
        await lookOf(o).catch(() => undefined);
      }
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lookVersion, canEdit]);

  const d = view.design;
  if (!view.enabled && !d) return <p className="py-4 text-[13px] text-muted">יצירת עיצובים כבויה בהגדרות AI.</p>;
  // before the approval there is no cover to make; one made earlier is only shown, until the next approval
  if (!view.approved) {
    return (
      <div className="space-y-3 py-4 text-center" data-testid="design-studio" data-status="WAITING_APPROVAL">
        <p className="text-[13px] text-muted">{waiting ?? (d?.finalUrl ? "הפרטים השתנו: תמונת השער תתעדכן אחרי אישור פרטי הספר." : "תמונת השער תיווצר אחרי אישור פרטי הספר.")}</p>
        {d?.finalUrl && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={`${d.finalUrl}&size=screen`} alt="תמונת השער שאושרה קודם" className="mx-auto w-full max-w-2xl rounded-md border border-rule opacity-80" data-testid="design-image" />
        )}
      </div>
    );
  }
  if (!d && preparing) {
    return (
      <p className="py-6 text-center text-[13px] text-muted" data-testid="design-studio" data-status="PREPARING">
        ה-AI מכין את תמונת השער לפי התוכן המאושר: היא תופיע כאן מעצמה בעוד רגע.
      </p>
    );
  }
  if (!d) {
    return (
      <div className="space-y-2 py-4 text-center" data-testid="design-studio">
        <p className="text-[13px] text-muted">עדיין אין עיצוב{label ? ` ל${label}` : ""}.</p>
        {canEdit && (
          <Button size="sm" variant="primary" icon={<Sparkles />} loading={busy === "create"} onClick={() => send("create", { action: "create" })}>
            יצירת עיצוב
          </Button>
        )}
      </div>
    );
  }
  const status = d.plainChosen || d.plan?.family === "plain" ? { label: "תמונה רגילה", tone: "neutral" as Tone } : (STATUS[d.status] ?? STATUS.PREVIEW!);
  const wideImage = d.fresh && d.wideUrl ? d.wideUrl : d.widePreviewUrl;
  const image = trying ? (variant === "bidspirit" ? trying.wideUrl : trying.url) : variant === "bidspirit" && wideImage ? wideImage : d.fresh && d.finalUrl ? d.finalUrl : d.previewUrl;
  const look = async (o: { he: string | null; en: string | null }) => {
    wanted.current = o.he ?? "";
    if ((d.copy.leadHe ?? null) === o.he) {
      setTrying(null);
      setLooking(null);
      return;
    }
    setLooking(o.he ?? "");
    try {
      const t = await lookOf(o);
      // another click came meanwhile: the last one wins
      if (wanted.current === (o.he ?? "")) setTrying({ leadHe: o.he, leadEn: o.en, url: t.url, wideUrl: t.wideUrl, hash: t.hash });
    } catch (e) {
      if (wanted.current === (o.he ?? "")) toast.error(errorMessage(e));
    } finally {
      if (wanted.current === (o.he ?? "")) setLooking(null);
    }
  };
  const planDirty = JSON.stringify(plan) !== JSON.stringify(d.plan);
  const copyDirty = JSON.stringify(copy) !== JSON.stringify(d.copy);
  const patch = (p: Partial<DesignPlan>) => setPlan((x) => (x ? { ...x, ...p } : x));
  const photos = view.pictures.filter((p) => !p.isCrop);
  const crops = view.pictures.filter((p) => p.isCrop);
  const name = (ref: string) => {
    const list = ref.startsWith("c:") ? crops : photos;
    const i = list.findIndex((p) => p.ref === ref);
    return `${ref.startsWith("c:") ? "תקריב" : "תמונה"} ${i + 1}`;
  };
  const thumb = (ref: string) => (ref.startsWith("c:") ? `/api/crops/${ref.slice(2)}/image?size=thumb` : `/api/assets/${ref.slice(2)}/thumb`);

  return (
    <div className="space-y-4" data-testid="design-studio" data-status={d.status}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={status.tone}>{status.label}</Badge>
          <span className="text-[12px] text-muted">{d.planSource === "MANUAL" ? "שונה ידנית" : "הצעת AI"}</span>
        </div>
        <div className="flex flex-wrap gap-2">
          {canEdit && (!view.isLot || view.combined) && (
            <Button size="sm" variant="primary" icon={<Sparkles />} loading={busy === "direct"} disabled={pending} onClick={() => send("direct", { action: "direct" }, "העיצוב מחדש התחיל. התמונה תתעדכן כאן בעוד כדקה-שתיים")}>
              עיצוב מחדש עם AI
            </Button>
          )}
          {canEdit && plan && (
            <Button size="sm" icon={<RefreshCw />} loading={busy === "variation"} disabled={pending} onClick={() => send("variation", { action: "variation" })}>
              וריאציה חדשה
            </Button>
          )}
          {d.finalUrl && d.fresh ? (
            <ButtonLink href={`${d.finalUrl}&download=1`} size="sm" icon={<Download />}>
              הורדת התמונה
            </ButtonLink>
          ) : (
            !d.plainChosen &&
            (pending ? (
              <span className="text-[12.5px] text-muted" data-testid="design-updating">התמונה מתעדכנת, ותישלח לבידספיריט מעצמה…</span>
            ) : (
              // saving an edit already makes the pictures; this is only for the rare case that one failed
              canEdit && (
                <Button size="sm" icon={<Download />} loading={busy === "render"} onClick={() => send("render", { action: "render" }, "התמונה בהכנה")}>
                  ניסיון נוסף לעדכן את התמונה
                </Button>
              )
            ))
          )}
          {canEdit && (
            <Button size="sm" variant="ghost" aria-expanded={editing} onClick={() => setEditing((x) => !x)}>
              {editing ? "סגירת העריכה" : "עריכת העיצוב"}
            </Button>
          )}
        </div>
      </div>
      {view.sharedWithLot && <p className="text-[12px] text-muted" data-testid="design-shared">זו תמונת השער של הספר עצמו: עריכה כאן משנה אותה גם בדף הספר במלאי.</p>}
      {canEdit && (
        <p className="text-[12px] text-muted" data-testid="design-help">
          {view.combined
            ? "עיצוב מחדש עם AI: כותב מחדש את הטקסטים בעברית ובאנגלית ומציג את התמונות הראשיות של הספרים (כדקה, בתשלום)."
            : view.isLot
              ? waiting ? "" : "עיצוב מחדש עם AI נעשה בדף הספר."
              : "עיצוב מחדש עם AI: עובר שוב על כל התמונות והתקריבים ובוחר מחדש (כדקה-שתיים, בתשלום)."} וריאציה חדשה: אותו חומר בסידור וצבעים אחרים, מיד ובלי עלות. כל שמירה מפיקה מעצמה את התמונות (גם הרחבה לבידספיריט), ואין צורך בצעד נוסף.
        </p>
      )}

      {(wideImage || trying) && !d.plainChosen && (
        <div className="mx-auto flex w-full max-w-[640px] items-center justify-between gap-2" data-testid="design-variants">
          <div className="inline-flex rounded-md border border-rule p-0.5" role="tablist" aria-label="סוג תמונת השער">
            {([["regular", "רגיל"], ["bidspirit", "לבידספיריט"]] as const).map(([v, label]) => (
              <button key={v} type="button" role="tab" aria-selected={variant === v} onClick={() => setVariant(v)} className={`rounded px-3 py-1 text-[13px] ${variant === v ? "bg-ink text-paper" : "text-ink-2 hover:bg-stone"}`} data-testid={`design-variant-${v}`}>
                {label}
              </button>
            ))}
          </div>
          {variant === "bidspirit" && d.wideUrl && <ButtonLink href={`${d.wideUrl}&download=1`} size="sm" icon={<Download />}>הורדה</ButtonLink>}
        </div>
      )}
      {canEdit && !d.plainChosen && (d.copy.leadOptions?.length ?? 0) > 0 && (
        <div className="mx-auto w-full max-w-[640px] space-y-1.5" data-testid="design-leads">
          <p className="text-[12px] text-muted">המילים הגדולות בשער. לחיצה רק מראה איך זה ייראה; השמירה (והשליחה לבידספיריט) רק בלחיצה על "בחירה":</p>
          <div className="flex flex-wrap gap-1.5">
            {[{ he: null as string | null, en: null as string | null }, ...(d.copy.leadOptions ?? [])].map((o, i) => {
              const saved = (d.copy.leadHe ?? null) === o.he;
              const looked = trying ? trying.leadHe === o.he : saved;
              return (
                <button key={o.he ?? "none"} type="button" disabled={!!busy} onClick={() => void look(o)} className={`rounded-full border px-3 py-1 text-[13px] ${looked ? "border-ink bg-ink text-paper" : "border-rule text-ink-2 hover:bg-stone"}`} data-testid={`design-lead-${i}`} aria-pressed={looked}>
                  {o.he ?? "בלי מילה גדולה"}
                  {saved && <span className="ms-1 text-[11px] opacity-80">· נבחר</span>}
                  {looking === (o.he ?? "") && <span className="ms-1 text-[11px] opacity-80" aria-live="polite">· טוען…</span>}
                </button>
              );
            })}
          </div>
          {trying && (
            <div className="flex flex-wrap items-center gap-2 rounded-md bg-warn-soft px-3 py-2 text-[12.5px] text-warn" data-testid="design-trying">
              <span>תצוגה מקדימה בלבד: זה עדיין לא נשמר.</span>
              <Button size="sm" variant="primary" loading={busy === "copy"} onClick={async () => { await send("copy", { action: "copy", copy: { ...d.copy, leadHe: trying.leadHe, leadEn: trying.leadEn }, lookHash: trying.hash }, "המילה הגדולה נבחרה"); setTrying(null); }}>
                בחירה
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setTrying(null)}>
                ביטול
              </Button>
            </div>
          )}
        </div>
      )}
      {image && !d.plainChosen ? (
        // eslint-disable-next-line @next/next/no-img-element
        <div className="relative mx-auto w-full max-w-[640px]">
          <img
            src={trying ? image : `${image}&size=screen`}
            alt={variant === "bidspirit" && wideImage ? "תמונת השער לבידספיריט" : "תצוגה מקדימה של תמונת השער"}
            fetchPriority="high"
            onLoad={(e) => setShownSrc(e.currentTarget.getAttribute("src") ?? "")}
            onError={(e) => setShownSrc(e.currentTarget.getAttribute("src") ?? "")}
            className={`w-full rounded-md border border-rule ${trying && shownSrc !== image ? "opacity-50" : ""}`}
            data-testid="design-image"
          />
          {trying && shownSrc !== image && <span className="absolute inset-0 flex items-center justify-center text-[13px] font-medium text-ink" aria-live="polite">טוען את התצוגה…</span>}
        </div>
      ) : (
        <div className="mx-auto flex aspect-[5/3] w-full max-w-[640px] items-center justify-center rounded-md border border-dashed border-rule-strong text-[13px] text-muted">
          <ImageOff className="me-2 size-4" aria-hidden />
          {d.plainChosen ? "תפורסם התמונה הראשית הרגילה" : "אין עדיין תצוגה מקדימה"}
        </div>
      )}
      {d.error && <p className="rounded-md bg-danger-soft px-3 py-2 text-[12.5px] text-danger">{d.error}</p>}
      {editing && (d.issues.length > 0 || d.warnings.length > 0) && (
        <ul className="rounded-md bg-warn-soft px-3 py-2 text-[12.5px] text-warn" data-testid="design-issues">
          {d.issues.map((i, n) => (
            <li key={`i${n}`}>
              {i.action === "removed" ? "הושמט" : "הוחלף"}: &quot;{i.value}&quot; - {i.reason}
            </li>
          ))}
          {d.warnings.filter((w) => !d.issues.some((i) => w.includes(i.value))).map((w, n) => (
            <li key={`w${n}`}>{w}</li>
          ))}
        </ul>
      )}

      {canEdit && plan && editing && (
        <>
          <div className="flex flex-wrap gap-2">
            {d.hasAiPlan && d.planSource === "MANUAL" && (
              <Button size="sm" variant="ghost" icon={<RotateCcw />} loading={busy === "reset"} onClick={() => send("reset", { action: "reset" }, "העיצוב חזר להצעת ה-AI")}>
                ביטול השינויים הידניים
              </Button>
            )}
            <Button size="sm" variant="ghost" icon={<ImageOff />} onClick={() => send("plain", { action: "plain", plain: !d.plainChosen })}>
              {d.plainChosen ? "חזרה לתמונה המעוצבת" : "לפרסם תמונה רגילה בלי עיצוב"}
            </Button>
          </div>

          <details className="rounded-md border border-rule" open>
            <summary className="cursor-pointer px-3 py-2 text-[13px] font-medium">עיצוב ופריסה</summary>
            <div className="grid gap-3 border-t border-rule p-3 sm:grid-cols-2 lg:grid-cols-3">
              <Labeled label="צבעים">
                <Select value={plan.palette} onChange={(e) => patch({ palette: e.target.value as DesignPlan["palette"] })}>
                  {view.options.palettes.map((p) => (
                    <option key={p} value={p}>
                      {PALETTE[p] ?? p}
                    </option>
                  ))}
                </Select>
              </Labeled>
              <Labeled label="פריסה">
                <Select value={plan.arrangement} onChange={(e) => patch({ arrangement: e.target.value })}>
                  {view.options.arrangements.map((a) => (
                    <option key={a} value={a}>
                      {ARRANGEMENT[a] ?? PAGE_LAYOUT[a] ?? a}
                    </option>
                  ))}
                </Select>
              </Labeled>
              <Labeled label="צד הטקסט">
                <Select value={plan.panelSide} onChange={(e) => patch({ panelSide: e.target.value as "start" | "end" })}>
                  <option value="start">ימין</option>
                  <option value="end">שמאל</option>
                </Select>
              </Labeled>
              <Labeled label="שפה">
                <Select value={plan.languages} onChange={(e) => patch({ languages: e.target.value as "he" | "he_en" })}>
                  <option value="he_en">עברית ואנגלית</option>
                  <option value="he">עברית בלבד</option>
                </Select>
              </Labeled>
              <Labeled label="יחס התמונה">
                <Select value={plan.profile} onChange={(e) => patch({ profile: e.target.value as DesignPlan["profile"] })}>
                  {view.options.profiles.map((p) => (
                    <option key={p} value={p}>
                      {PROFILE[p] ?? p}
                    </option>
                  ))}
                </Select>
              </Labeled>
              <Labeled label="גופן הכותרת">
                <Select value={plan.heFont} onChange={(e) => patch({ heFont: e.target.value as DesignPlan["heFont"] })}>
                  {Object.entries(TITLE_FONT).map(([value, text]) => (
                    <option key={value} value={value}>
                      {text}
                    </option>
                  ))}
                </Select>
              </Labeled>
              <Labeled label="גופן השורות הקטנות">
                <Select value={plan.subFont} onChange={(e) => patch({ subFont: e.target.value as DesignPlan["subFont"] })}>
                  {Object.entries(SUB_FONT).map(([value, text]) => (
                    <option key={value} value={value}>
                      {text}
                    </option>
                  ))}
                </Select>
              </Labeled>
              <div className="flex flex-col gap-1.5 text-[13px]">
                <Checkbox label="פס מיתוג" checked={plan.branding.strip} onChange={(e) => patch({ branding: { ...plan.branding, strip: e.target.checked } })} />
                <Checkbox label="לוגו" checked={plan.branding.logo} onChange={(e) => patch({ branding: { ...plan.branding, logo: e.target.checked } })} />
                <Checkbox label="עיגול אדום" checked={plan.badge.show} onChange={(e) => patch({ badge: { ...plan.badge, show: e.target.checked } })} />
                <Checkbox label="שורה מעל השם" checked={plan.hook !== "none"} onChange={(e) => patch({ hook: e.target.checked ? "kicker" : "none" })} />
              </div>
              <div className="flex flex-col gap-1.5 text-[13px]">
                <Checkbox label="כותרת משנה" checked={plan.show.subtitle} onChange={(e) => patch({ show: { ...plan.show, subtitle: e.target.checked } })} />
                <Checkbox label="מחבר" checked={plan.show.author} onChange={(e) => patch({ show: { ...plan.show, author: e.target.checked } })} />
                <Checkbox label="מקום ושנה" checked={plan.show.placeYear} onChange={(e) => patch({ show: { ...plan.show, placeYear: e.target.checked } })} />
              </div>
            </div>
          </details>

          <details className="rounded-md border border-rule">
            <summary className="cursor-pointer px-3 py-2 text-[13px] font-medium">תמונות, מיקום וגודל</summary>
            <div className="space-y-3 border-t border-rule p-3">
              {plan.images.map((img, i) => (
                <div key={img.ref} className="flex flex-wrap items-center gap-3 text-[12px]">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={thumb(img.ref)} alt="" className="size-12 rounded border border-rule object-contain" />
                  <span className="w-16 font-medium">{name(img.ref)}</span>
                  {img.box && (
                    <Button size="sm" variant="ghost" onClick={() => patch({ images: plan.images.map((x, n) => (n === i ? { ...x, box: null } : x)) })}>
                      הצגת הצילום המלא
                    </Button>
                  )}
                  <Slider label="גודל" min={0.5} max={1.4} step={0.02} value={img.scale} onChange={(scale) => patch({ images: plan.images.map((x, n) => (n === i ? { ...x, scale } : x)) })} />
                  <Slider label="סיבוב" min={-12} max={12} step={0.5} value={img.rot} onChange={(rot) => patch({ images: plan.images.map((x, n) => (n === i ? { ...x, rot } : x)) })} />
                  <Slider label="אופקי" min={-0.25} max={0.25} step={0.01} value={img.jx} onChange={(jx) => patch({ images: plan.images.map((x, n) => (n === i ? { ...x, jx } : x)) })} />
                  <Slider label="אנכי" min={-0.25} max={0.25} step={0.01} value={img.jy} onChange={(jy) => patch({ images: plan.images.map((x, n) => (n === i ? { ...x, jy } : x)) })} />
                  <span className="flex gap-0.5">
                    <IconAct label="הקדמה" disabled={i === 0} onClick={() => patch({ images: swap(plan.images, i, i - 1) })} icon={<ArrowUp className="size-3.5" />} />
                    <IconAct label="אחורה" disabled={i === plan.images.length - 1} onClick={() => patch({ images: swap(plan.images, i, i + 1) })} icon={<ArrowDown className="size-3.5" />} />
                    <Button size="sm" variant="ghost" disabled={plan.images.length === 1} onClick={() => patch({ images: plan.images.filter((_, n) => n !== i) })}>
                      הסרה
                    </Button>
                  </span>
                </div>
              ))}
              {plan.images.length < 5 && (
                <Select
                  value=""
                  aria-label="הוספת תמונה לעיצוב"
                  className="w-auto"
                  onChange={(e) => e.target.value && patch({ images: [...plan.images, { ref: e.target.value, rot: 0, scale: 1, jx: 0, jy: 0, hidden: false, box: null }] })}
                >
                  <option value="">הוספת תמונה...</option>
                  {view.pictures.filter((p) => !plan.images.some((x) => x.ref === p.ref)).map((p) => (
                    <option key={p.ref} value={p.ref}>
                      {name(p.ref)}
                    </option>
                  ))}
                </Select>
              )}
            </div>
          </details>

          <details className="rounded-md border border-rule">
            <summary className="cursor-pointer px-3 py-2 text-[13px] font-medium">
              הגדלות (<span className="num">{plan.magnifiers.length}</span>)
            </summary>
            <div className="space-y-3 border-t border-rule p-3">
              {plan.magnifiers.map((m, i) => (
                <div key={m.ref} className="flex flex-wrap items-center gap-2 text-[12px]">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={thumb(m.ref)} alt="" className="size-12 rounded border border-rule object-contain" />
                  <Select value={m.shape} className="w-auto" aria-label="צורה" onChange={(e) => patch({ magnifiers: plan.magnifiers.map((x, n) => (n === i ? { ...x, shape: e.target.value as typeof m.shape } : x)) })}>
                    {view.options.shapes.map((s) => (
                      <option key={s} value={s}>
                        {SHAPE[s]}
                      </option>
                    ))}
                  </Select>
                  <Select value={m.corner} className="w-auto" aria-label="מיקום" onChange={(e) => patch({ magnifiers: plan.magnifiers.map((x, n) => (n === i ? { ...x, corner: e.target.value as typeof m.corner, x: null, y: null } : x)) })}>
                    {Object.entries(CORNER).map(([k, v]) => (
                      <option key={k} value={k}>
                        {v}
                      </option>
                    ))}
                  </Select>
                  <Slider label="גודל" min={0.2} max={0.55} step={0.01} value={m.size} onChange={(size) => patch({ magnifiers: plan.magnifiers.map((x, n) => (n === i ? { ...x, size } : x)) })} />
                  <Checkbox label="כיתוב" checked={m.caption} onChange={(e) => patch({ magnifiers: plan.magnifiers.map((x, n) => (n === i ? { ...x, caption: e.target.checked } : x)) })} />
                  <Checkbox label="קו למקור" checked={m.connector} onChange={(e) => patch({ magnifiers: plan.magnifiers.map((x, n) => (n === i ? { ...x, connector: e.target.checked } : x)) })} />
                  <Button size="sm" variant="ghost" onClick={() => patch({ magnifiers: plan.magnifiers.filter((_, n) => n !== i) })}>
                    הסרה
                  </Button>
                </div>
              ))}
              {plan.magnifiers.length < 3 && crops.length > 0 && (
                <Select value="" className="w-auto" aria-label="הוספת הגדלה" onChange={(e) => e.target.value && patch({ magnifiers: [...plan.magnifiers, { ref: e.target.value, shape: "oval", corner: plan.magnifiers.length ? "top-inner" : "bottom-outer", size: 0.3, caption: true, connector: false, x: null, y: null }] })}>
                  <option value="">הוספת הגדלה מתקריב...</option>
                  {crops.filter((c) => !plan.magnifiers.some((m) => m.ref === c.ref)).map((c) => (
                    <option key={c.ref} value={c.ref}>
                      {name(c.ref)}
                    </option>
                  ))}
                </Select>
              )}
              {crops.length === 0 && <p className="text-[12px] text-muted">אין תקריבים: צרו תקריב בלשונית התקריבים.</p>}
            </div>
          </details>

          {planDirty && (
            <div className="flex gap-2">
              <Button size="sm" variant="primary" loading={busy === "plan"} onClick={() => send("plan", { action: "plan", plan }, "העיצוב עודכן")}>
                החלת השינויים
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setPlan(d.plan)}>
                ביטול
              </Button>
            </div>
          )}

          {copy && (
            <details className="rounded-md border border-rule">
              <summary className="cursor-pointer px-3 py-2 text-[13px] font-medium">טקסטים</summary>
              <div className="space-y-3 border-t border-rule p-3">
                <p className="text-[12px] text-muted">מה שתכתבו או תשנו כאן יוצג בתמונה בדיוק כפי שנכתב. הצעות של ה-AI שאינן מופיעות בכותרת ובתיאור הקטלוגי המאושרים יושמטו. שדה שמרוקנים חוזר להיות לפי הכותרת והתיאור.</p>
                <div className="grid gap-2 sm:grid-cols-2">
                  {TEXT_FIELDS.map(([k, v]) => (
                    <Labeled key={k} label={v}>
                      <Input value={(copy[k] as string | null) ?? ""} dir={String(k).endsWith("En") ? "ltr" : "rtl"} onChange={(e) => setCopy({ ...copy, [k]: e.target.value || (k === "titleHe" ? "" : null) })} />
                    </Labeled>
                  ))}
                </div>
                <Labeled label="רקע על הפריט">
                  <Textarea rows={3} maxLength={340} value={copy.aboutHe ?? ""} onChange={(e) => setCopy({ ...copy, aboutHe: e.target.value || null })} />
                </Labeled>
                <Checkbox label="הפרטים הם רשימת החיבורים שבכרך" checked={copy.multiWork} onChange={(e) => setCopy({ ...copy, multiWork: e.target.checked })} />
                <Labeled label="פרטים (שורה לכל פרט, עד 5)">
                  <Textarea
                    rows={5}
                    value={copy.points.map((x) => x.he).join("\n")}
                    // a line a person rewrote no longer rests on the passage the old one was taken from
                    onChange={(e) => setCopy({ ...copy, points: e.target.value.split("\n").slice(0, 5).map((he) => ({ he: he.slice(0, 90), quote: copy.points.find((x) => x.he === he)?.quote ?? null })) })}
                  />
                </Labeled>
                <div className="flex flex-wrap gap-3">
                  {BADGE_CODES.map((b) => (
                    <Checkbox key={b} label={BADGE_LABEL[b].he} checked={copy.badges.includes(b)} onChange={(e) => setCopy({ ...copy, badges: e.target.checked ? [...copy.badges, b].slice(0, 4) : copy.badges.filter((x) => x !== b) })} />
                  ))}
                </div>
                {plan.magnifiers.map((m) => {
                  const key = m.ref.slice(2);
                  return (
                    <Labeled key={key} label={`כיתוב להגדלה - ${name(m.ref)}`}>
                      <Input
                        value={copy.captions[key]?.he ?? ""}
                        onChange={(e) => {
                          const captions = { ...copy.captions };
                          if (e.target.value) captions[key] = { he: e.target.value, en: captions[key]?.en ?? null, quote: null };
                          else delete captions[key];
                          setCopy({ ...copy, captions });
                        }}
                      />
                    </Labeled>
                  );
                })}
                {copyDirty && (
                  <Button size="sm" variant="primary" loading={busy === "copy"} onClick={() => send("copy", { action: "copy", copy }, "הטקסטים עודכנו")}>
                    שמירת הטקסטים
                  </Button>
                )}
              </div>
            </details>
          )}
        </>
      )}
    </div>
  );
}

const swap = <T,>(list: T[], a: number, b: number) => {
  const out = [...list];
  [out[a], out[b]] = [out[b]!, out[a]!];
  return out;
};

function Labeled({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1 text-[12px] font-medium text-ink-2">
      {label}
      {children}
    </label>
  );
}

function Slider({ label, value, min, max, step, onChange }: { label: string; value: number; min: number; max: number; step: number; onChange: (v: number) => void }) {
  return (
    <label className="flex items-center gap-1 text-muted">
      {label}
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} className="w-24" dir="ltr" />
    </label>
  );
}

function IconAct({ label, icon, onClick, disabled }: { label: string; icon: React.ReactNode; onClick: () => void; disabled?: boolean }) {
  return (
    <button type="button" aria-label={label} title={label} disabled={disabled} onClick={onClick} className="rounded p-1 text-muted hover:bg-stone disabled:opacity-30">
      {icon}
    </button>
  );
}
