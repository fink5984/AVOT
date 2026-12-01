import { requirePageUser } from "@/server/auth/principal";
import { PageBody, PageHeader } from "@/components/ui/misc";
import { taskFilters, taskList, taskQuerySchema, taskSummary, visibleGroups } from "@/server/services/tasks";
import { TasksClient } from "./tasks-client";

export const metadata = { title: "מרכז משימות" };

/**
 * "מרכז משימות": what needs handling, grouped, with counts - a working layer over the books, statuses and screens that
 * already exist. Only the groups relevant to this person's permissions are shown; a click opens the filtered list.
 */
export default async function TasksPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const user = await requirePageUser();
  const sp = await searchParams;
  const parsed = taskQuerySchema.safeParse(Object.fromEntries(Object.entries(sp).filter(([, v]) => v)));
  const q = parsed.success ? parsed.data : taskQuerySchema.parse({});
  const groups = visibleGroups(user);
  const chosen = q.group && groups.some((g) => g.key === q.group) ? q : { ...q, group: undefined };
  const [summary, list, filters] = await Promise.all([taskSummary(user, chosen), chosen.group ? taskList(user, chosen) : Promise.resolve(null), taskFilters(user)]);
  return (
    <>
      <PageHeader title="מרכז משימות" meta={<span>מה דורש טיפול עכשיו. ספר יכול להופיע ביותר מקבוצה אחת, ולכן אין סכום כולל.</span>} />
      <PageBody>
        <TasksClient
          initial={{ at: new Date().toISOString(), groups: summary, list }}
          filters={filters}
          initialQuery={{ group: chosen.group ?? "", consignorId: chosen.consignorId ?? "", houseId: chosen.houseId ?? "", catalogId: chosen.catalogId ?? "", sort: chosen.sort, page: chosen.page }}
        />
      </PageBody>
    </>
  );
}
