"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { api } from "@/lib/api";
import { cn } from "@/lib/cn";
import { RUN_STATUS_LABEL } from "@/lib/bidspirit-labels";
import { pollWhileHere } from "@/lib/active-polling";
import type { CatalogSyncOverview } from "@/server/bidspirit/views";

/** One line on the catalog screen: where it is linked and how many lots are up to date. Loaded after the page. */
export function BidspiritStrip({ catalogId }: { catalogId: string }) {
  const [data, setData] = useState<CatalogSyncOverview | null>(null);
  const onItsWay = data?.lots.filter((l) => l.state === "SYNCING").length ?? 0;
  useEffect(() => {
    // the line needs the counts only: the light reading leaves out what every lot was sent as
    const load = () => void api<CatalogSyncOverview>(`/api/catalogs/${catalogId}/bidspirit?light=1`).then(setData, () => undefined);
    load();
    if (!onItsWay) return;
    return pollWhileHere(load, 5000);
  }, [catalogId, onItsWay]);
  if (!data?.link) return null;
  const { counts, link, runs } = data;
  return (
    <p className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-muted" data-testid="bidspirit-strip">
      <span className="font-medium text-ink">ביטספיריט{data.connection?.mode === "MOCK" ? " (סימולציה)" : ""}</span>
      <span>מכירה {link.number ?? link.externalId}</span>
      <span className={cn(onItsWay > 0 && "font-medium text-info")}>{onItsWay ? `מסנכרן ${onItsWay}…` : runs[0] ? RUN_STATUS_LABEL[runs[0].status] : "טרם הועלה"}</span>
      <span>
        <span className="num">{counts.synced}</span> מסונכרנים
      </span>
      <span>
        <span className="num">{counts.pending}</span> ממתינים
      </span>
      <span className={cn(counts.failed + counts.conflicts > 0 && "text-danger")}>
        <span className="num">{counts.failed + counts.conflicts}</span> נכשלו
      </span>
      <Link href={`/catalogs/${catalogId}/bidspirit`} className="font-medium underline">
        דוח השינויים
      </Link>
    </p>
  );
}
