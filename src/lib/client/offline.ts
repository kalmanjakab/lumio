"use client";

import { localKeys, readLocal, removeLocal, writeLocal } from "./storage";
import { clearOutbox } from "./outbox";
import type { StudyData } from "@/lib/study-types";
import type { GradeThresholds } from "@/lib/db/schema";

// Offline tárolt készletek a böngészőben (szöveg; a képeket a service worker tárolja).
// Mindenkinél automatikus: a meglátogatott készletek és a háttérben letöltött offline csomag kerül ide.
// Kijelentkezéskor minden offline adat törlődik az eszközről.

export type OfflineCard = { id: string; term: string; definition: string; imageId?: string | null };
export type OfflineSet = {
  id: string;
  title: string;
  description?: string;
  termLang: string;
  definitionLang: string;
  groupId?: string | null;
  groupName?: string | null;
  isOwn?: boolean;
  gradeThresholds?: GradeThresholds | null;
  cards: OfflineCard[];
  savedAt: number;
};

const PREFIX = "off:set:";
const DATA_PREFIX = "off:data:";
const PENDING = "off:pending";
export const OFFLINE_MAX_SETS = 300;
export const OFFLINE_EVENT = "flashly:offline-changed";

function emit() {
  try {
    window.dispatchEvent(new Event(OFFLINE_EVENT));
  } catch {
    /* nincs teendő */
  }
}

export function listOffline(): OfflineSet[] {
  return localKeys(PREFIX)
    .map((k) => readLocal<OfflineSet | null>(k, null))
    .filter((s): s is OfflineSet => Boolean(s && Array.isArray(s.cards)))
    .sort((a, b) => a.title.localeCompare(b.title));
}

export function readOfflineSet(id: string): OfflineSet | null {
  const s = readLocal<OfflineSet | null>(PREFIX + id, null);
  return s && Array.isArray(s.cards) ? s : null;
}

/**
 * A listában ugyanaz a tartalom csak egyszer szerepeljen (pl. egy nyilvános készlet és a saját másolata):
 * azonos cím és azonos kártyák esetén a saját, illetve a frissebben mentett példány marad.
 */
export function dedupeOffline(sets: OfflineSet[]): OfflineSet[] {
  const sig = (s: OfflineSet) => `${s.title.trim().toLowerCase()}|${s.cards.length}|${s.cards.map((c) => c.term + "\u0001" + c.definition).join("\u0002")}`;
  const best = new Map<string, OfflineSet>();
  for (const s of sets) {
    const key = sig(s);
    const prev = best.get(key);
    if (!prev || (s.isOwn && !prev.isOwn) || (Boolean(s.isOwn) === Boolean(prev.isOwn) && s.savedAt > prev.savedAt)) best.set(key, s);
  }
  const keep = new Set([...best.values()].map((s) => s.id));
  return sets.filter((s) => keep.has(s.id));
}

/** Egy készlet utoljára letöltött saját tanulási adatai (fióknál). */
export function readOfflineData(id: string): StudyData | null {
  return readLocal<StudyData | null>(DATA_PREFIX + id, null);
}

/** Tanulási adatok eltárolása offline használatra; régebbi betöltés nem írja felül az újabbat. */
export function saveOfflineData(id: string, data: StudyData) {
  const prev = readOfflineData(id);
  if (prev && (prev.loadedAt ?? 0) > (data.loadedAt ?? 0)) return;
  writeLocal(DATA_PREFIX + id, data);
}

export function isSavedOffline(id: string) {
  return readLocal<OfflineSet | null>(PREFIX + id, null) !== null;
}

function write(set: Omit<OfflineSet, "savedAt">): boolean {
  const prev = set.gradeThresholds === undefined ? readOfflineSet(set.id) : null;
  const value: OfflineSet = {
    id: set.id,
    title: set.title,
    description: set.description,
    termLang: set.termLang,
    definitionLang: set.definitionLang,
    groupId: set.groupId ?? null,
    groupName: set.groupName ?? null,
    isOwn: set.isOwn,
    gradeThresholds: set.gradeThresholds ?? prev?.gradeThresholds ?? null,
    cards: set.cards.map((c) => ({ id: c.id, term: c.term, definition: c.definition, imageId: c.imageId ?? null })),
    savedAt: Date.now(),
  };
  writeLocal(PREFIX + set.id, value);
  return readLocal<OfflineSet | null>(PREFIX + set.id, null)?.savedAt === value.savedAt;
}

/** Egy készlet mentése (vagy frissítése). Ha betelt a hely, a legrégebben mentett készletek kiesnek. */
export function saveOffline(set: Omit<OfflineSet, "savedAt">): "ok" | "error" {
  if (!isSavedOffline(set.id)) {
    const all = localKeys(PREFIX)
      .map((k) => readLocal<OfflineSet | null>(k, null))
      .filter((s): s is OfflineSet => Boolean(s))
      .sort((a, b) => a.savedAt - b.savedAt);
    while (all.length >= OFFLINE_MAX_SETS) removeLocal(PREFIX + all.shift()!.id);
  }
  let ok = write(set);
  // Tele a tároló: a legrégebbi készleteket kiengedjük, és újrapróbáljuk.
  for (let i = 0; !ok && i < 10; i++) {
    const oldest = listOffline()
      .filter((s) => s.id !== set.id)
      .sort((a, b) => a.savedAt - b.savedAt)[0];
    if (!oldest) break;
    removeLocal(PREFIX + oldest.id);
    ok = write(set);
  }
  emit();
  return ok ? "ok" : "error";
}

/**
 * A háttérben letöltött teljes offline csomag eltárolása (fontossági sorrendben).
 * Ami már nem elérhető (pl. törölt készlet), az kikerül. Ha betelik a hely, a sor végén lévők maradnak ki.
 */
export function replaceOffline(sets: Omit<OfflineSet, "savedAt">[], data: Record<string, StudyData> = {}): number {
  const keep = new Set(sets.map((s) => s.id));
  for (const k of localKeys(PREFIX)) if (!keep.has(k.slice(PREFIX.length))) removeLocal(k);
  for (const k of localKeys(DATA_PREFIX)) if (!keep.has(k.slice(DATA_PREFIX.length))) removeLocal(k);
  let saved = 0;
  for (const s of sets.slice(0, OFFLINE_MAX_SETS)) {
    if (!write(s)) {
      // Nincs több hely: a maradékot eltávolítjuk, hogy ne maradjon félig frissített régi példány.
      for (const rest of sets.slice(saved)) removeLocal(PREFIX + rest.id);
      break;
    }
    saved++;
  }
  // A tanulási adatok a kártyák után jönnek (fontossági sorrendben); ha betelik a hely, a többi kimarad.
  for (const s of sets.slice(0, saved)) if (data[s.id]) saveOfflineData(s.id, data[s.id]!);
  emit();
  return saved;
}

export function removeOffline(id: string) {
  removeLocal(PREFIX + id);
  removeLocal(DATA_PREFIX + id);
  emit();
}

/** Kijelentkezéskor: minden offline adat törlése erről az eszközről (helyi tároló, várólista, tárolt oldalak és képek). */
export async function clearOffline() {
  for (const k of localKeys("off:")) removeLocal(k);
  await clearOutbox().catch(() => {});
  try {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith("flashly-pages-") || k.startsWith("flashly-img-")).map((k) => caches.delete(k)));
  } catch {
    /* nincs Cache API */
  }
  emit();
}

// ---------- Offline tanulás „kimenő postafiókja” ----------
// Offline nem tudjuk elküldeni a napi aktivitást; napra bontva eltesszük, és online állapotban elküldjük.

function localDay() {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function addOfflineActivity(items: number) {
  const p = readLocal<Record<string, number>>(PENDING, {});
  const day = localDay();
  p[day] = Math.min(100000, (p[day] ?? 0) + items);
  writeLocal(PENDING, p);
}

/** A ma offline megválaszolt kártyák száma (a régebbi napok elvesznek: azokat a szerver már nem tudja jóváírni). */
export function takeOfflineActivity(): number {
  const p = readLocal<Record<string, number>>(PENDING, {});
  removeLocal(PENDING);
  return p[localDay()] ?? 0;
}
