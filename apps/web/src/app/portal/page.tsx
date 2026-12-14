import Link from "next/link";
import { BookOpen, ImageOff, Search } from "lucide-react";
import { requirePortalPage } from "@/server/auth/principal";
import { listMyBooks } from "@/server/services/consignor-portal";
import { PortalLive } from "@/components/portal/portal-live";
import { SaleLine } from "@/components/portal/sale-line";
import { BookStateChip } from "@/components/portal/book-state";
import { fmt } from "@/i18n";

export const metadata = { title: "הספרים שלי" };

/** "הספרים שלי": simple cards (photo, name, catalog headline, state), searchable, a page at a time. */
export default async function PortalHome({ searchParams }: { searchParams: Promise<{ q?: string; page?: string }> }) {
  const p = await requirePortalPage();
  const sp = await searchParams;
  const q = (sp.q ?? "").trim();
  const data = await listMyBooks(p, { q, page: Number(sp.page ?? 1) || 1 });
  const link = (page: number) => `/portal?${new URLSearchParams({ ...(q ? { q } : {}), ...(page > 1 ? { page: String(page) } : {}) })}`;

  return (
    <div className="space-y-6">
      <PortalLive />
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[24px] font-semibold tracking-[-0.02em]">הספרים שלי</h1>
          <p className="mt-1 text-[14px] text-muted">
            <span className="num">{fmt.num(data.total)}</span> {q ? "תוצאות" : "ספרים"}. {data.selfManaged ? "פתחו ספר כדי לערוך ולאשר את הכותרת והתיאור." : "פתחו ספר כדי לבדוק ולתקן את הכותרת והתיאור."}
          </p>
        </div>
        <form action="/portal" method="get" role="search" className="relative w-full sm:w-80">
          <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-faint" aria-hidden />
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

      {data.books.length === 0 ? (
        <div className="card flex flex-col items-center gap-2 px-6 py-16 text-center">
          <BookOpen className="size-8 text-faint" />
          <p className="font-medium">{q ? "לא נמצאו ספרים מתאימים" : "עדיין אין ספרים משויכים אליכם"}</p>
          {q && (
            <Link href="/portal" className="text-[13px] text-muted underline">
              הצגת כל הספרים
            </Link>
          )}
        </div>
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
                  <BookStateChip state={b.state} selfManaged={data.selfManaged} approved={b.approved} className="absolute start-2 top-2 shadow-card" />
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
