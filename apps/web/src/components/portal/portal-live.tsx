"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { api } from "@/lib/api";

/*
 * Keeps a portal page in step with the staff's side: it polls one small value (GET /api/portal/stamp) every few seconds
 * while the tab is visible (and at once when it becomes visible), and refreshes the page when it changed - a new official text,
 * an approval or a withdrawal, a decision on a request, photos, an AI run. The first value is the baseline (nothing refreshes
 * on arrival). The consignor's own typing is never lost: while something is unsaved or being saved the refresh waits for the
 * next poll (portalBusy). Same choice as the staff's pages: polling, no connection to keep alive.
 */
export const portalBusy = { current: false };

const POLL_MS = 5000;

export function PortalLive({ book }: { book?: string }) {
  const router = useRouter();
  const last = useRef<string | null>(null);
  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const url = `/api/portal/stamp${book ? `?book=${encodeURIComponent(book)}` : ""}`;
    const poll = async () => {
      if (document.visibilityState === "visible") {
        try {
          const { stamp } = await api<{ stamp: string }>(url);
          if (stop) return;
          if (last.current === null) last.current = stamp;
          else if (stamp !== last.current && !portalBusy.current) {
            last.current = stamp;
            router.refresh();
          }
        } catch {
          /* temporary: keep polling */
        }
      }
      if (!stop) timer = setTimeout(poll, POLL_MS);
    };
    void poll();
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        clearTimeout(timer);
        timer = setTimeout(poll, 200);
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stop = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [book, router]);
  return null;
}
