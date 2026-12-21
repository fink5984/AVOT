import Link from "next/link";
import { BookOpen, ImageOff, LayoutGrid, Library, List, Search } from "lucide-react";
import { cn } from "@/lib/cn";
import { requirePortalPage } from "@/server/auth/principal";
import { listMyBooks } from "@/server/services/consignor-portal";
import { PortalLive } from "@/components/portal/portal-live";
import { SaleLine } from "@/components/portal/sale-line";
import { BookStateChip } from "@/components/portal/book-state";
import { fmt } from "@/i18n";

export const metadata = { title: "הספרים שלי" };

/**
 * "הספרים שלי": a LIST by default (a row for each book: small photo, name, headline, state, where it is) or the cards, searchable,
 * with one button for "only books that are in a catalog"; a page at a time. The choices live in the address (view, catalog), so
 * a link or a refresh keeps them.
 */
export default async function PortalHome({ searchParams }: { searchParams: Promise<{ q?: string; page?: string; view?: string; catalog?: string }> }) {
  const p = await requirePortalPage();
  const sp = await searchParams;
  const q = (sp.q ?? "").trim();
  const view: "list" | "cards" = sp.view === "cards" ? "cards" : "list";
  const inCatalog = sp.catalog === "1";
  const data = await listMyBooks(p, { q, page: Number(sp.page ?? 1) || 1, inCatalog, pageSize: view === "list" ? 50 : 24 });
  /** the address with the current choices, changed by `over` (a page number is dropped unless given) */
  const href = (over: { page?: number; view?: "list" | "cards"; catalog?: boolean } = {}) => {
    const v = over.view ?? view;
    const c = over.catalog ?? inCatalog;
    const params = new URLSearchParams({ ...(q ? { q } : {}), ...(v === "cards" ? { view: "cards" } : {}), ...(c ? { catalog: "1" } : {}), ...(over.page && over.page > 1 ? { page: String(over.page) } : {}) });
    return `/portal${params.size ? `?${params}` : ""}`;
  };
  const link = (page: number) => href({ page });
  const seg = "inline-flex h-9 items-center gap-1.5 px-3 text-[13px] font-medium transition-colors";

  return (
    <div className="space-y-6">
      <PortalLive />
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[24px] font-semibold tracking-[-0.02em]">הספרים שלי</h1>
          <p className="mt-1 text-[14px] text-muted">
            <span className="num">{fmt.num(data.total)}</span> {q ? "תוצאות" : inCatalog ? "ספרים בקטלוג" : "ספרים"}. {data.readOnly ? "פתחו ספר כדי לראות את הכותרת, התיאור, התמונות והמחיר." : data.selfManaged ? "פתחו ספר כדי לערוך ולאשר את הכותרת והתיאור." : "פתחו ספר כדי לבדוק ולתקן את הכותרת והתיאור."}
          </p>
        </div>
        <form action="/portal" method="get" role="search" className="relative w-full sm:w-80">
          <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-faint" aria-hidden />
          {view === "cards" && <input type="hidden" name="view" value="cards" />}
          {inCatalog && <input type="hidden" name="catalog" value="1" />}
          <input
            type="search"
            name="q"
            defaultValue={q}
            placeholder="חיפוש לפי שם הספר או הכותרת"
            aria-label="חיפוש ספרים"
            className="h-10 w-full rounded-md border border-rule-strong bg-paper ps-9 pe-3 text-[14px] shadow-card outline-none focus:border-ink/60 focus:ring-[3px] focus:ring-ink/8"
          />
        </form>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <div className="inline-flex overflow-hidden rounded-md border border-rule-strong bg-paper shadow-card" role="group" aria-label="סוג תצוגה">
          <Link href={href({ view: "list" })} aria-current={view === "list" ? "true" : undefined} data-testid="portal-view-list" className={cn(seg, view === "list" ? "bg-ink text-white" : "text-ink-2 hover:bg-stone")}>
            <List className="size-4" aria-hidden /> רשימה
          </Link>
          <Link href={href({ view: "cards" })} aria-current={view === "cards" ? "true" : undefined} data-testid="portal-view-cards" className={cn(seg, "border-s border-rule-strong", view === "cards" ? "bg-ink text-white" : "text-ink-2 hover:bg-stone")}>
            <LayoutGrid className="size-4" aria-hidden /> קוביות
          </Link>
        </div>
        <Link
          href={href({ catalog: !inCatalog })}
          aria-pressed={inCatalog}
          data-testid="portal-filter-catalog"
          className={cn("inline-flex h-9 items-center gap-1.5 rounded-md border px-3 text-[13px] font-medium shadow-card transition-colors", inCatalog ? "border-ink bg-ink text-white" : "border-rule-strong bg-paper text-ink-2 hover:bg-stone")}
        >
          <Library className="size-4" aria-hidden /> רק ספרים בקטלוג
        </Link>
      </div>

      {data.books.length === 0 ? (
        <div className="card flex flex-col items-center gap-2 px-6 py-16 text-center">
          <BookOpen className="size-8 text-faint" />
          <p className="font-medium">{q || inCatalog ? "לא נמצאו ספרים מתאימים" : "עדיין אין ספרים משויכים אליכם"}</p>
          {(q || inCatalog) && (
            <Link href={view === "cards" ? "/portal?view=cards" : "/portal"} className="text-[13px] text-muted underline">
              הצגת כל הספרים
            </Link>
          )}
        </div>
      ) : (
        view === "list" ? (
          <ul className="card divide-y divide-rule overflow-hidden" data-testid="portal-list">
            {data.books.map((b) => (
              <li key={b.id}>
                <Link href={`/portal/books/${b.id}`} className="group flex items-center gap-3 px-3 py-2.5 hover:bg-stone-2 sm:gap-4 sm:px-4" data-testid="portal-book-row">
                  <span className="relative flex size-14 shrink-0 items-center justify-center overflow-hidden rounded-md border border-rule bg-stone-2">
                    {b.thumbUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={b.thumbUrl} alt="" loading="lazy" className="size-full object-contain p-0.5" style={b.rotation ? { transform: `rotate(${b.rotation}deg)` } : undefined} />
                    ) : (
                      <ImageOff className="size-5 text-faint" aria-label="אין תמונה" />
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[14.5px] font-semibold">{b.title}</span>
                    <span className="block truncate text-[13px] text-ink-2">{b.headline ?? <span className="text-faint">ללא כותרת קטלוגית</span>}</span>
                    <span className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
                      <BookStateChip state={b.state} approved={b.approved} />
                      <SaleLine sale={b.sale} />
                    </span>
                  </span>
                  <span className="num hidden shrink-0 font-mono text-[12px] text-muted sm:block">{b.inventoryNumber}</span>
                  <span className="sr-only sm:not-sr-only sm:text-[13px] sm:font-medium sm:text-ink sm:group-hover:underline">לבדיקה ועריכה ←</span>
                </Link>
              </li>
            ))}
          </ul>
        ) : (
        <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
          {data.books.map((b) => (
            <li key={b.id}>
              <Link href={`/portal/books/${b.id}`} className="card group flex h-full flex-col overflow-hidden transition-shadow hover:shadow-pop" data-testid="portal-book-card">
                <div className="relative flex aspect-[4/3] items-center justify-center overflow-hidden bg-stone-2">
                  {b.thumbUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={b.thumbUrl} alt="" loading="lazy" className="max-h-full max-w-full object-contain transition-transform group-hover:scale-[1.02]" style={b.rotation ? { transform: `rotate(${b.rotation}deg)` } : undefined} />
                  ) : (
                    <ImageOff className="size-7 text-faint" aria-label="אין תמונה" />
                  )}
                  <span className="absolute start-2 top-2 shadow-card"><BookStateChip state={b.state} approved={b.approved} /></span>
                </div>
                <div className="flex flex-1 flex-col gap-1 px-4 py-3">
                  <h2 className="line-clamp-2 text-[15px] font-semibold leading-snug">{b.title}</h2>
                  {b.headline ? <p className="line-clamp-2 text-[13px] leading-snug text-ink-2">{b.headline}</p> : <p className="text-[13px] text-faint">ללא כותרת קטלוגית</p>}
                  <SaleLine sale={b.sale} className="pt-1" />
                  <div className="mt-auto flex items-center justify-between pt-2 text-[12px] text-muted">
                    <span className="num font-mono">{b.inventoryNumber}</span>
                    <span className="font-medium text-ink group-hover:underline">לבדיקה ועריכה ←</span>
                  </div>
                </div>
              </Link>
            </li>
          ))}
        </ul>
        )
      )}

      {data.pages > 1 && (
        <nav aria-label="דפים" className="flex items-center justify-center gap-2 text-[13.5px]">
          {data.page > 1 && (
            <Link href={link(data.page - 1)} className="rounded-md px-3 py-1.5 hover:bg-stone">
              הקודם
            </Link>
          )}
          <span className="text-muted">
            עמוד <span className="num">{data.page}</span> מתוך <span className="num">{data.pages}</span>
          </span>
          {data.page < data.pages && (
            <Link href={link(data.page + 1)} className="rounded-md px-3 py-1.5 hover:bg-stone">
              הבא
            </Link>
          )}
        </nav>
      )}
    </div>
  );
}
