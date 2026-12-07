import { requirePageUser } from "@/server/auth/principal";
import { listConnections } from "@/server/bidspirit/connection";
import { IntegrationsClient } from "./integrations-client";

export const metadata = { title: "אינטגרציות" };

export default async function IntegrationsPage() {
  const user = await requirePageUser("settings.manage");
  return <IntegrationsClient initial={await listConnections(user)} />;
}
