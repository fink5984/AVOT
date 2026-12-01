import { authenticateUser } from "@/server/auth/principal";
import { json, route } from "@/server/http";
import { taskList, taskQuerySchema, taskSummary } from "@/server/services/tasks";

/**
 * "מרכז משימות": the counts of the task groups this person may see and, for one chosen group, its filtered list. One
 * request is the whole refresh of the screen (it polls this, there is no second refresh mechanism). Everything is read
 * from the existing tables; the groups are decided by the person's permissions on the server.
 */
export const GET = route(async (req) => {
  const user = await authenticateUser(req);
  const sp = Object.fromEntries(new URL(req.url).searchParams);
  const q = taskQuerySchema.parse(Object.fromEntries(Object.entries(sp).filter(([, v]) => v !== "")));
  const [groups, list] = await Promise.all([taskSummary(user, q), q.group ? taskList(user, q) : Promise.resolve(null)]);
  return json({ at: new Date().toISOString(), groups, list });
});
