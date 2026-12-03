"use client";

// Automatikus offline előkészítés (mindenkinél, nem kikapcsolható):
// 1) letölti az összes elérhető készletet a kártyákkal a helyi tárolóba,
// 2) a service workerrel előre eltárolja a fontos oldalakat (főoldal, könyvtár, készletek és tanulási módok) és a képeket.
import { api } from "./api";
import { BUILD_ID } from "./app-update";
import { replaceOffline, type OfflineSet } from "./offline";
import type { StudyData } from "@/lib/study-types";
import { readLocal, writeLocal } from "./storage";

const SYNC_KEY = "off:sync";
const SYNC_EVERY_MS = 12 * 3600_000;
const MODES = ["flashcards", "learn", "test", "match", "review", "dictation"];
const CORE_PAGES = ["/", "/library", "/review", "/stats", "/notifications", "/settings", "/search"];
const FULL_SETS = 30;
const MAX_PAGES = 450;

type BundleSet = Omit<OfflineSet, "savedAt">;
type SyncMark = { at: number; build: string; who: string };

function postToWorker(msg: unknown, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve) => {
    if (!("serviceWorker" in navigator)) return resolve(null);
    const timer = setTimeout(() => resolve(null), timeoutMs);
    navigator.serviceWorker.ready
      .then((reg) => {
        const target = reg.active;
        if (!target) {
          clearTimeout(timer);
          return resolve(null);
        }
        const ch = new MessageChannel();
        ch.port1.onmessage = (e) => {
          clearTimeout(timer);
          resolve(e.data);
        };
        target.postMessage(msg, [ch.port2]);
      })
      .catch(() => {
        clearTimeout(timer);
        resolve(null);
      });
  });
}

/** Az oldalak listája fontossági sorrendben: alapoldalak, az első készletek minden módja, a többinek a fő oldalai. */
export function pagesFor(setIds: string[]): string[] {
  const out = [...CORE_PAGES];
  setIds.forEach((id, i) => {
    out.push(`/sets/${id}`);
    for (const m of i < FULL_SETS ? MODES : MODES.slice(0, 2)) out.push(`/sets/${id}/${m}`);
  });
  return out.slice(0, MAX_PAGES);
}

let running = false;

/** Ha régen volt (vagy fiókváltás / új verzió óta még nem), lefuttatja a teljes offline előkészítést. */
export async function syncOffline(who: string, force = false): Promise<void> {
  if (running || typeof window === "undefined" || navigator.onLine === false) return;
  const mark = readLocal<SyncMark | null>(SYNC_KEY, null);
  if (!force && mark && mark.who === who && mark.build === BUILD_ID && Date.now() - mark.at < SYNC_EVERY_MS) return;
  running = true;
  try {
    const { sets, data } = await api<{ sets: BundleSet[]; data?: Record<string, StudyData> }>("/api/offline/sets");
    replaceOffline(sets, data ?? {});
    const images = sets.flatMap((s) => s.cards.filter((c) => c.imageId).map((c) => `/img/${c.imageId}`));
    // Az oldalak letöltése a háttérben (service workerben) fut; akár percekig is tarthat.
    await postToWorker({ type: "flashly:warm", pages: pagesFor(sets.map((s) => s.id)), images }, 15 * 60_000);
    writeLocal(SYNC_KEY, { at: Date.now(), build: BUILD_ID, who } satisfies SyncMark);
  } catch (e) {
    console.warn("[offline]", e);
  } finally {
    running = false;
  }
}

const lastWarm = new Map<string, number>();

/**
 * Az éppen megnyitott oldal eltárolása (az appon belüli navigációnál a böngésző nem kér le új HTML-t,
 * ezért magunk kérjük meg a service workert). Ha friss példány már van a tárban, nem tölti le újra.
 */
export async function warmCurrentPage(path: string) {
  if (typeof window === "undefined" || navigator.onLine === false || !("caches" in window)) return;
  if (/^\/(login|offline|adm-internal|api)(\/|$)/.test(path)) return;
  const now = Date.now();
  if (now - (lastWarm.get(path) ?? 0) < 10 * 60_000) return;
  lastWarm.set(path, now);
  try {
    const hit = await caches.match(new URL(path, window.location.origin).href);
    const date = hit ? Date.parse(hit.headers.get("date") || "") : NaN;
    if (hit && Number.isFinite(date) && now - date < 30 * 60_000) return;
  } catch {
    /* nincs Cache API */
  }
  await postToWorker({ type: "flashly:warm", pages: [path] }, 60_000);
}
