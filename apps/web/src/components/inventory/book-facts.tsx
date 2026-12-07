import Link from "next/link";
import type { UserPrincipal } from "@/server/auth/principal";
import { can } from "@/server/auth/permissions";
import type { getItemDetail } from "@/server/services/inventory";
import { Panel } from "@/components/ui/misc";
import { fmt, t } from "@/i18n";

type Detail = NonNullable<Awaited<ReturnType<typeof getItemDetail>>>;

/** "פרטים" of one book: on its page in the inventory and on its tab in a combined lot. */
export function BookFacts({ user, detail }: { user: UserPrincipal; detail: Detail }) {
  const { item, categoryCounts } = detail;
  const dims = [item.heightMm, item.widthMm, item.depthMm].some(Boolean) ? `${item.heightMm ?? "?"}×${item.widthMm ?? "?"}×${item.depthMm ?? "?"} מ״מ` : null;
  return (
    <Panel title="פרטים">
      <dl className="grid grid-cols-[110px_1fr] gap-x-3 gap-y-2 px-5 py-4 text-[13px]">
        <dt className="text-muted">מפקיד</dt>
        <dd>
          {item.consignor ? (
            can(user.role, "consignor.view") ? (
              <Link href={`/consignors/${item.consignor.id}`} className="font-medium hover:underline">
                {item.consignor.name}
              </Link>
            ) : (
              item.consignor.name
            )
          ) : (
            <span className="text-warn">ללא מפקיד{can(user.role, "inventory.edit") ? " — אפשר להשלים בעריכת הספר" : ""}</span>
          )}
        </dd>
        <dt className="text-muted">קטגוריית גודל</dt>
        <dd>{t.bookSize[item.sizeCategory]}</dd>
        {dims && (
          <>
            <dt className="text-muted">מידות</dt>
            <dd className="num">{dims}</dd>
          </>
        )}
        {item.internalNotes && (
          <>
            <dt className="text-muted">הערות פנימיות</dt>
            <dd className="whitespace-pre-line">{item.internalNotes}</dd>
          </>
        )}
        <dt className="text-muted">תמונות</dt>
        <dd>
          {Object.entries(categoryCounts)
            .map(([c, n]) => `${t.categoryShort[c as keyof typeof t.categoryShort]} ${n}`)
            .join(" · ")}
        </dd>
        <dt className="text-muted">נקלט</dt>
        <dd>{fmt.dateTime(item.receivedAt)}</dd>
      </dl>
    </Panel>
  );
}
