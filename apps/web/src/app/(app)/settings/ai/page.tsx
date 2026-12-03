import { requirePageUser } from "@/server/auth/principal";
import { getSettingsScreen } from "@/server/ai/settings";
import { db } from "@/server/db";
import { listCategories } from "@/server/services/categories";
import { AiSettingsClient } from "./ai-settings-client";
import { PipelineSettingsPanel } from "./pipeline-settings-client";
import { CategoriesPanel } from "./categories-client";

export const metadata = { title: "הגדרות AI" };

/** The "הגדרות AI" tab: the one active provider + model, reasoning, prompts and style examples. Admin only. */
export default async function AiSettingsPage() {
  const admin = await requirePageUser("ai.settings");
  const [screen, houses, categories] = await Promise.all([
    getSettingsScreen(admin.organizationId),
    db.auctionHouse.findMany({ where: { organizationId: admin.organizationId }, orderBy: { sortOrder: "asc" }, select: { id: true, name: true } }),
    listCategories(admin.organizationId),
  ]);
  return (
    <div className="space-y-6">
      <AiSettingsClient initial={screen} />
      <div className="mx-auto max-w-4xl space-y-6">
        <PipelineSettingsPanel initial={screen.effective.pipeline} capabilities={screen.effective.capabilities} houses={houses} />
        <CategoriesPanel initial={categories} />
      </div>
    </div>
  );
}
