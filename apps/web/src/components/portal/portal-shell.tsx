"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { BookOpen, LogOut, UserRound } from "lucide-react";
import { Wordmark } from "@/components/brand";
import { api } from "@/lib/api";
import { cn } from "@/lib/cn";

/** The consignor portal's frame: a slim top bar (no sidebar, no internal navigation), the content, a quiet footer. */
export function PortalShell({ name, consignorName, selfManaged = false, readOnly = false, children }: { name: string; consignorName: string; selfManaged?: boolean; readOnly?: boolean; children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  async function logout() {
    await api("/api/auth/logout", { method: "POST" }).catch(() => undefined);
    router.replace("/login");
    router.refresh();
  }
  const tab = (href: string, label: string, icon: React.ReactNode, active: boolean) => (
    <Link
      href={href}
      className={cn("inline-flex h-9 items-center gap-1.5 rounded-md px-3 text-[13.5px] font-medium transition-colors", active ? "bg-stone text-ink" : "text-ink-2 hover:bg-stone-2 hover:text-ink")}
      aria-current={active ? "page" : undefined}
    >
      {icon}
      {label}
    </Link>
  );
  return (
    <div className="flex min-h-dvh flex-col bg-canvas">
      <header className="sticky top-0 z-30 border-b border-rule bg-paper/95 backdrop-blur">
        <div className="mx-auto flex h-16 w-full max-w-[1760px] items-center gap-3 px-4 sm:px-6 lg:px-10">
          <Link href="/portal" aria-label="הספרים שלי" className="shrink-0">
            <Wordmark size="sm" />
          </Link>
          <span className="hidden h-6 w-px bg-rule-strong sm:block" aria-hidden />
          <div className="hidden min-w-0 flex-col leading-tight sm:flex">
            <span className="text-[11.5px] text-muted">פורטל מפקידים</span>
            <span className="truncate text-[13.5px] font-semibold">{consignorName}</span>
          </div>
          <nav className="ms-auto flex items-center gap-1" aria-label="ניווט בפורטל">
            {tab("/portal", "הספרים שלי", <BookOpen className="size-4" />, pathname === "/portal" || pathname.startsWith("/portal/books"))}
            {tab("/portal/account", "החשבון שלי", <UserRound className="size-4" />, pathname.startsWith("/portal/account"))}
            <button type="button" onClick={() => void logout()} className="inline-flex h-9 items-center gap-1.5 rounded-md px-3 text-[13.5px] font-medium text-ink-2 hover:bg-stone-2 hover:text-ink" title={`התנתקות (${name})`}>
              <LogOut className="size-4" />
              <span className="hidden sm:inline">התנתקות</span>
            </button>
          </nav>
        </div>
      </header>
      <main className="mx-auto w-full max-w-[1760px] flex-1 px-4 py-6 sm:px-6 sm:py-8 lg:px-10">{children}</main>
      <footer className="border-t border-rule py-4 text-center text-[12px] text-faint">
        {readOnly ? "אבות | AVOT · חשבון לצפייה בלבד" : selfManaged ? "אבות | AVOT · התוכן הקטלוגי בניהול עצמאי שלכם: שמירה כטיוטה לא משנה את הקטלוג, ואישור סופי מעדכן אותו מיד" : "אבות | AVOT · השינויים שלכם נשמרים כטיוטה ונכנסים לקטלוג רק לאחר אישור צוות אבות"}
      </footer>
    </div>
  );
}
