import { notFound } from "next/navigation";
import { requirePageUser } from "@/server/auth/principal";
import { canUser } from "@/server/auth/permissions";
import { canSeeHouse } from "@/server/auth/houses";
import { db } from "@/server/db";
import { catalogOverview } from "@/server/bidspirit/views";
import { CatalogSync } from "@/components/bidspirit/catalog-sync";
import { PageBody, PageHeader } from "@/components/ui/misc";

export const metadata = { title: "סנכרון לביטספיריט" };

export default async function CatalogBidspiritPage({ params }: { params: Promise<{ catalogId: string }> }) {
  const user = await requirePageUser("bidspirit.view");
  const { catalogId } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(catalogId)) notFound();
  const catalog = await db.catalog.findFirst({ where: { id: catalogId, organizationId: user.organizationId }, include: { auctionHouse: true } });
  if (!catalog || !canSeeHouse(user, catalog.auctionHouseId)) notFound();
  const overview = await catalogOverview(user, catalogId);
  return (
    <>
      <PageHeader
        breadcrumbs={[
          { label: catalog.auctionHouse.name, href: `/houses/${catalog.auctionHouse.slug}` },
          { label: `קטלוג ${catalog.number} · ${catalog.name}`, href: `/catalogs/${catalog.id}` },
          { label: "ביטספיריט" },
        ]}
        title="סנכרון לביטספיריט"
      />
      <PageBody>
        <CatalogSync initial={overview} canManageConnection={canUser(user, "settings.manage")} />
      </PageBody>
    </>
  );
}
