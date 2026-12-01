import { requirePortalPage } from "@/server/auth/principal";
import { db } from "@/server/db";
import { PortalShell } from "@/components/portal/portal-shell";

export const metadata = { title: { default: "פורטל מפקידים", template: "%s · פורטל מפקידים · אבות" } };

/**
 * The consignor portal: a separate frame, outside the internal app (no sidebar, no internal screen). Only a CONSIGNOR
 * account gets here; staff are sent back to the system, signed-out visitors to the login page.
 */
export default async function PortalLayout({ children }: { children: React.ReactNode }) {
  const p = await requirePortalPage();
  const consignor = await db.consignor.findFirst({ where: { id: p.consignorId, organizationId: p.organizationId }, select: { name: true } });
  return (
    <PortalShell name={p.name} consignorName={consignor?.name ?? p.name}>
      {children}
    </PortalShell>
  );
}
