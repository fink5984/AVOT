import { requirePortalPage } from "@/server/auth/principal";
import { PortalPasswordForm } from "@/components/portal/password-form";

export const metadata = { title: "החשבון שלי" };

export default async function PortalAccountPage() {
  const p = await requirePortalPage();
  return (
    <div className="mx-auto max-w-lg space-y-6">
      <h1 className="text-[24px] font-semibold tracking-[-0.02em]">החשבון שלי</h1>
      <section className="card px-5 py-4 text-[14px]">
        <dl className="grid grid-cols-[110px_1fr] gap-y-2">
          <dt className="text-muted">שם</dt>
          <dd>{p.name}</dd>
          <dt className="text-muted">אימייל לכניסה</dt>
          <dd>
            <bdi>{p.email}</bdi>
          </dd>
        </dl>
        <p className="mt-3 text-[12.5px] text-muted">לשינוי השם או כתובת האימייל, או אם שכחתם את הסיסמה, פנו לצוות אבות.</p>
      </section>
      <PortalPasswordForm />
    </div>
  );
}
