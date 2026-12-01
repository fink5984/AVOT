import Link from "next/link";
import { UserRound } from "lucide-react";
import { cn } from "@/lib/cn";

/** "תיקוני מפקיד ממתינים" in the inventory / catalog lists: a consignor proposal waits; the click opens it. */
export function ConsignorChangeBadge({ href, className }: { href: string | null; className?: string }) {
  if (!href) return null;
  return (
    <Link
      href={href}
      className={cn("relative z-10 inline-flex items-center gap-1 whitespace-nowrap rounded-full bg-accent-soft px-2 py-0.5 text-[11.5px] font-medium text-accent-2 hover:underline", className)}
      title="המפקיד הציע תיקונים לכותרת או לתיאור, והם ממתינים להחלטה"
      data-testid="consignor-change-badge"
    >
      <UserRound className="size-3" aria-hidden />
      תיקוני מפקיד ממתינים
    </Link>
  );
}
