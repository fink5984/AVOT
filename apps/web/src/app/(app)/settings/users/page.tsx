import { requirePageUser } from "@/server/auth/principal";
import { db } from "@/server/db";
import { UsersAdmin } from "./users-client";

export const metadata = { title: "משתמשים" };

export default async function UsersPage() {
  const admin = await requirePageUser("user.manage");
  const [users, invites, houses] = await Promise.all([
    // staff only: consignor portal accounts are managed from their consignor card ("גישה לפורטל המפקיד")
    db.user.findMany({ where: { organizationId: admin.organizationId, role: { not: "CONSIGNOR" } }, orderBy: [{ status: "asc" }, { name: "asc" }], include: { houseAccess: true } }),
    db.invite.findMany({ where: { organizationId: admin.organizationId, role: { not: "CONSIGNOR" }, acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date() } }, orderBy: { createdAt: "desc" } }),
    db.auctionHouse.findMany({ where: { organizationId: admin.organizationId }, orderBy: { sortOrder: "asc" } }),
  ]);
  return (
    <>
      <UsersAdmin
        activeCount={users.filter((u) => u.status === "ACTIVE").length}
        currentUserId={admin.userId}
        houses={houses.map((h) => ({ id: h.id, name: h.name }))}
        users={users.map((u) => ({
          id: u.id,
          name: u.name,
          email: u.email,
          role: u.role as Exclude<typeof u.role, "CONSIGNOR">,
          status: u.status,
          lastActiveAt: u.lastActiveAt?.toISOString() ?? null,
          houseIds: u.houseAccess.map((h) => h.auctionHouseId),
          canApprove: u.extraPermissions.includes("item.review.approve"),
          extraPermissions: u.extraPermissions,
        }))}
        invites={invites.map((i) => ({ id: i.id, name: i.name, email: i.email, role: i.role as Exclude<typeof i.role, "CONSIGNOR">, expiresAt: i.expiresAt.toISOString() }))}
      />
    </>
  );
}
