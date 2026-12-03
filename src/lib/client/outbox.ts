"use client";

// Kimenő várólista (fiókos felhasználóknak). Minden háttérmentés előbb ide kerül (localStorage),
// és csak sikeres küldés után törlődik. Net nélkül a változások megmaradnak, és amint újra van net,
// sorban elmennek. Az elküldött tételekből egy rövid naplót is tartunk: ezzel a gyorsítótárból
// betöltött (régebbi) oldalon is a legfrissebb állapot látszik.

import { api, ApiClientError } from "./api";
import { readLocal, removeLocal, writeLocal } from "./storage";

export type OutboxItem = {
  id: string;
  ts: number;
  path: string;
  method: string;
  body: Record<string, unknown>;
  key?: string;
  tries?: number;
  pending?: boolean;
};

const QUEUE = "u:outbox";
const SENT = "u:outbox-sent";
const SENT_MAX = 400;
const SENT_TTL = 14 * 86400_000;
const MAX_TRIES = 6;
export const OUTBOX_EVENT = "flashly:outbox-changed";

function readQueue(): OutboxItem[] {
  return readLocal<OutboxItem[]>(QUEUE, []);
}

function writeQueue(q: OutboxItem[]) {
  if (q.length) writeLocal(QUEUE, q);
  else removeLocal(QUEUE);
  try {
    window.dispatchEvent(new Event(OUTBOX_EVENT));
  } catch {
    /* nincs teendő */
  }
}

function remember(item: OutboxItem) {
  const now = Date.now();
  const list = readLocal<OutboxItem[]>(SENT, []).filter((x) => now - x.ts < SENT_TTL && (!item.key || x.key !== item.key));
  list.push({ ...item, tries: undefined });
  writeLocal(SENT, list.slice(-SENT_MAX));
}

/** Hány változás vár még küldésre. */
export function pendingCount() {
  return readQueue().length;
}

/** A még el nem küldött és a nemrég elküldött tételek (időrendben) – a helyi állapot rárakásához. */
export function localChanges(): OutboxItem[] {
  const all = [...readLocal<OutboxItem[]>(SENT, []), ...readQueue().map((x) => ({ ...x, pending: true }))];
  return all.sort((a, b) => a.ts - b.ts);
}

/** Azonos kulcsú, még el nem küldött tételt lecserél (pl. a tanulási állapotból csak a legutolsó számít). */
function coalesceKey(path: string, method: string, body: Record<string, unknown>) {
  if (method === "PUT" && (path === "/api/me/study-state" || path === "/api/me/mode-settings")) return `${path}|${body.materialId}|${body.mode}`;
  if (path === "/api/me/starred") return `${path}|${body.cardId}`;
  return undefined;
}

let seq = 0;

/** Háttérmentés sorba állítása, majd azonnali küldési kísérlet. */
export function enqueue(path: string, body: Record<string, unknown>, method = "POST") {
  const key = coalesceKey(path, method, body);
  const q = readQueue().filter((x) => !key || x.key !== key);
  q.push({
    id: `${Date.now().toString(36)}-${(seq++).toString(36)}`,
    ts: Date.now(),
    path,
    method,
    body,
    key,
  });
  writeQueue(q.slice(-2000));
  void flushOutbox();
}

let current: Promise<void> | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

function scheduleFlush(ms: number) {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    void flushOutbox();
  }, ms);
}

/** Sorban elküldi a várakozó tételeket. Hálózati hibánál megáll, és később újrapróbálja. */
export function flushOutbox(): Promise<void> {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return Promise.resolve();
  // Ha már fut egy küldés, ahhoz csatlakozunk (az az időközben érkezett tételeket is elviszi).
  if (!current) current = runFlush().finally(() => (current = null));
  return current;
}

async function runFlush(): Promise<void> {
  for (;;) {
    const q = readQueue();
    const item = q[0];
    if (!item) return;
    let drop = false;
    try {
      // „keepalive”: oldalváltáskor se szakadjon meg a küldés (a böngésző ezt csak kis kéréseknél engedi).
      const keepalive = JSON.stringify(item.body).length < 60_000;
      await api(item.path, { method: item.method, body: item.body, keepalive });
      remember(item);
      drop = true;
    } catch (e) {
      const status = e instanceof ApiClientError ? e.status : 0;
      if (status === 0 || status === 429 || status >= 500) {
        // Átmeneti hiba: megtartjuk; szerverhibánál pár próbálkozás után eldobjuk, hogy ne akassza a sort.
        if (status >= 500 && (item.tries ?? 0) + 1 >= MAX_TRIES) drop = true;
        else {
          const cur = readQueue();
          if (cur[0]?.id === item.id) writeQueue([{ ...item, tries: (item.tries ?? 0) + (status === 0 ? 0 : 1) }, ...cur.slice(1)]);
          scheduleFlush(status === 0 ? 15_000 : 30_000);
          return;
        }
      } else drop = true; // 4xx: a kérés maga hibás (pl. törölt készlet), újraküldve sem lenne jó.
    }
    if (drop) {
      const cur = readQueue();
      writeQueue(cur.filter((x) => x.id !== item.id));
    }
  }
}

/** Kijelentkezéskor: minden helyi tétel törlése (előtte a hívó egy flushOutbox()-szal még elküldi, amit tud). */
export async function clearOutbox() {
  removeLocal(QUEUE);
  removeLocal(SENT);
}

if (typeof window !== "undefined") {
  window.addEventListener("online", () => void flushOutbox());
  window.addEventListener("pagehide", () => void flushOutbox());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void flushOutbox();
  });
  setTimeout(() => void flushOutbox(), 1500);
}
