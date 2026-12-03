"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { CloudOff, RefreshCw } from "lucide-react";
import { syncOffline, warmCurrentPage } from "@/lib/client/offline-sync";
import { OUTBOX_EVENT, pendingCount } from "@/lib/client/outbox";
import { useSettings } from "../providers";
import { writeLocal } from "@/lib/client/storage";

/**
 * Offline működés mindenkinek: háttérben letölti a készleteket és oldalakat, eltárolja a megnyitott oldalt,
 * és net nélkül egy sávban jelzi, hogy offline vagy (és hány változás vár küldésre).
 */
export function OfflineSync() {
  const { viewer, settings, hydrated } = useSettings();
  const pathname = usePathname();
  const t = useTranslations("offline");
  const [online, setOnline] = useState(true);
  const [pending, setPending] = useState(0);
  const who = viewer.kind === "user" ? `u:${viewer.username}` : "guest";

  useEffect(() => {
    if (process.env.NODE_ENV !== "production" || !hydrated) return;
    // Az első betöltés után, amikor már nem lassítja az oldalt.
    const id = setTimeout(() => void syncOffline(who), 4000);
    const onOnline = () => void syncOffline(who);
    window.addEventListener("online", onOnline);
    return () => {
      clearTimeout(id);
      window.removeEventListener("online", onOnline);
    };
  }, [who, hydrated]);

  // A fiók alapadatai és a beállítások: net nélkül az offline nézet ezekkel indul (a fiók szerinti tárolással).
  useEffect(() => {
    if (!hydrated || window.location.pathname === "/offline") return;
    writeLocal("off:viewer", viewer);
    writeLocal("off:settings", settings);
  }, [viewer, settings, hydrated]);

  useEffect(() => {
    if (process.env.NODE_ENV !== "production") return;
    const id = setTimeout(() => void warmCurrentPage(window.location.pathname + window.location.search), 2500);
    return () => clearTimeout(id);
  }, [pathname]);

  useEffect(() => {
    const update = () => {
      setOnline(navigator.onLine !== false);
      setPending(pendingCount());
    };
    update();
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    window.addEventListener(OUTBOX_EVENT, update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
      window.removeEventListener(OUTBOX_EVENT, update);
    };
  }, []);

  if (online && pending === 0) return null;
  return (
    <div role="status" className="pointer-events-none fixed inset-x-0 top-[calc(env(safe-area-inset-top)+0.5rem)] z-40 flex justify-center px-4">
      <div className="flex max-w-md items-center gap-2 rounded-full bg-fg/90 px-3 py-1.5 text-xs font-semibold text-bg shadow-pop">
        {online ? <RefreshCw className="size-4 shrink-0 animate-spin" aria-hidden /> : <CloudOff className="size-4 shrink-0" aria-hidden />}
        <span>{online ? t("syncing", { count: pending }) : pending > 0 ? t("bannerPending", { count: pending }) : t("banner")}</span>
      </div>
    </div>
  );
}
