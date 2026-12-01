import { requirePageUser } from "@/server/auth/principal";
import { PageBody, PageHeader } from "@/components/ui/misc";
import { filterSchema, productivityReport } from "@/server/services/productivity";
import { ProductivityClient } from "./productivity-client";

export const metadata = { title: "תפוקת עובדים" };

/**
 * "תפוקת עובדים": what each employee actually did in the system, for a day / week / month / any period (Israeli time).
 * System admin only - the role itself, not a permission that can be granted. The default is today.
 */
export default async function ProductivityPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const user = await requirePageUser("audit.view");
  const sp = await searchParams;
  const parsed = filterSchema.safeParse(Object.fromEntries(Object.entries(sp).filter(([, v]) => v)));
  const filter = parsed.success ? parsed.data : filterSchema.parse({});
  const report = await productivityReport(user, filter);
  return (
    <>
      <PageHeader title="תפוקת עובדים" meta={<span>מה כל עובד ביצע בפועל. נספרים ספרים ייחודיים ופעולות בנפרד. פעולות AI אוטומטיות ופעולות מפקידים מוצגות בנפרד.</span>} />
      <PageBody>
        <ProductivityClient initial={report} />
      </PageBody>
    </>
  );
}
