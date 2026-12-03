"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { ArrowLeft, BarChart3, CalendarClock, Ear, FileCheck2, Home, Layers, Library, RefreshCcw, Settings, Shapes, WifiOff } from "lucide-react";
import { AppProviders, type ClientViewer } from "../providers";
import { FlashcardsMode } from "../modes/flashcards-mode";
import { LearnMode } from "../modes/learn-mode";
import { TestMode } from "../modes/test-mode";
import { MatchMode } from "../modes/match-mode";
import { DictationMode } from "../modes/dictation-mode";
import { ReviewMode } from "../modes/review-mode";
import { GlobalReview } from "../modes/global-review";
import { dedupeOffline, listOffline, readOfflineData, readOfflineSet, type OfflineSet } from "@/lib/client/offline";
import { readGuestSrs, withLocalChanges } from "@/lib/client/study-store";
import { readLocal } from "@/lib/client/storage";
import { isDue } from "@/lib/srs";
import { DEFAULT_THRESHOLDS } from "@/lib/grading-scale";
import { DEFAULT_USER_SETTINGS, type UserSettings } from "@/lib/validation";
import type { CardDTO, MaterialDTO, StudyData } from "@/lib/study-types";
import type { DueItem } from "@/lib/server/review";

// Net nélkül a service worker ezt az oldalt adja minden olyan címre, amelynek nincs letöltött példánya.
// A cím (pl. /sets/<id>/learn) alapján a böngészőben tárolt adatokból rajzoljuk ki ugyanazt a tanulási módot,
// mint online. A címet még a Next.js indulása előtt eltesszük, mert az a saját útvonalára írhatja át.
const START_PATH = typeof window !== "undefined" ? window.location.pathname + window.location.search : "/offline";

const MODES = [
  { key: "flashcards", icon: Layers },
  { key: "learn", icon: RefreshCcw },
  { key: "test", icon: FileCheck2 },
  { key: "match", icon: Shapes },
  { key: "review", icon: CalendarClock },
  { key: "dictation", icon: Ear },
] as const;
type ModeKey = (typeof MODES)[number]["key"];

type Route = { kind: "hub" } | { kind: "set"; id: string } | { kind: "mode"; id: string; mode: ModeKey; subset: string[] | null } | { kind: "today" };

function parseRoute(path: string): Route {
  const url = new URL(path, "http://x");
  const m = url.pathname.match(/^\/sets\/([0-9a-f-]{36})(?:\/([a-z]+))?\/?$/i);
  if (m) {
    const id = m[1]!.toLowerCase();
    const mode = MODES.find((x) => x.key === m[2])?.key;
    if (mode) {
      const cards = url.searchParams.get("cards");
      return { kind: "mode", id, mode, subset: cards ? cards.split(",").slice(0, 2000) : null };
    }
    if (!m[2]) return { kind: "set", id };
  }
  if (url.pathname === "/review") return { kind: "today" };
  return { kind: "hub" };
}

function toMaterial(s: OfflineSet): MaterialDTO {
  return {
    id: s.id,
    title: s.title,
    description: s.description ?? "",
    groupId: s.groupId ?? null,
    groupName: s.groupName ?? null,
    termLang: s.termLang,
    definitionLang: s.definitionLang,
    cardCount: s.cards.length,
    isOwn: Boolean(s.isOwn),
  };
}

function toCards(s: OfflineSet): CardDTO[] {
  return s.cards.map((c) => ({ id: c.id, term: c.term, definition: c.definition, imageId: c.imageId ?? null }));
}

function emptyData(): StudyData {
  return { modeSettings: {}, studyState: {}, progress: {}, starred: [], tests: [], matchBestMs: null, srs: {}, loadedAt: 0 };
}

/** Az összes letöltött készlet esedékes kártyái (a „Mai ismétlés” offline változata). */
function dueItems(kind: ClientViewer["kind"]): DueItem[] {
  const now = Date.now();
  const out: DueItem[] = [];
  for (const s of listOffline()) {
    const srs = kind === "user" ? withLocalChanges(s.id, readOfflineData(s.id) ?? emptyData()).srs : readGuestSrs(s.id);
    for (const c of s.cards) {
      const st = srs[c.id];
      if (st && isDue(st, now))
        out.push({ id: c.id, term: c.term, definition: c.definition, imageId: c.imageId ?? null, materialId: s.id, materialTitle: s.title, termLang: s.termLang, definitionLang: s.definitionLang, srs: st });
    }
  }
  return out.sort((a, b) => a.srs.due - b.srs.due).slice(0, 200);
}

type Boot = { viewer: ClientViewer; settings: UserSettings; route: Route };

export function OfflineApp() {
  const [boot, setBoot] = useState<Boot | null>(null);
  useEffect(() => {
    const stored = readLocal<ClientViewer | null>("off:viewer", null);
    const viewer: ClientViewer = stored && stored.kind === "user" ? { ...stored, mustChangePassword: false, aiWelcome: false } : { kind: "guest" };
    const settings = { ...DEFAULT_USER_SETTINGS, ...readLocal<Partial<UserSettings>>("off:settings", {}) };
    if (viewer.kind === "guest") Object.assign(settings, readLocal<Partial<UserSettings>>("settings", {}));
    const el = document.documentElement;
    if (settings.theme === "light" || settings.theme === "dark") el.setAttribute("data-theme", settings.theme);
    setBoot({ viewer, settings, route: parseRoute(START_PATH) });
  }, []);

  if (!boot) return <div className="min-h-dvh" />;
  return (
    <AppProviders initialSettings={boot.settings} viewer={boot.viewer}>
      <OfflineRoute route={boot.route} kind={boot.viewer.kind} />
    </AppProviders>
  );
}

function OfflineRoute({ route, kind }: { route: Route; kind: ClientViewer["kind"] }) {
  const [items, setItems] = useState<DueItem[] | null>(null);
  useEffect(() => {
    if (route.kind === "today") setItems(dueItems(kind));
  }, [route, kind]);

  if (route.kind === "today") return items ? <GlobalReview serverItems={items} /> : <div className="min-h-dvh" />;
  if (route.kind === "hub") return <Hub />;
  const set = readOfflineSet(route.id);
  if (!set) return <Hub missing />;
  if (route.kind === "set") return <SetOverview set={set} />;

  const material = toMaterial(set);
  const cards = toCards(set);
  // Fióknál a legutóbb letöltött saját adatok (a még el nem küldött változásokat a mód maga rakja rá).
  const data = kind === "user" ? (readOfflineData(set.id) ?? emptyData()) : null;
  switch (route.mode) {
    case "flashcards":
      return <FlashcardsMode material={material} cards={cards} serverData={data} />;
    case "learn":
      return <LearnMode material={material} cards={cards} serverData={data} subset={route.subset} />;
    case "test":
      return <TestMode material={material} cards={cards} serverData={data} thresholds={set.gradeThresholds ?? DEFAULT_THRESHOLDS} />;
    case "match":
      return <MatchMode material={material} cards={cards} serverData={data} />;
    case "dictation":
      return <DictationMode material={material} cards={cards} serverData={data} />;
    case "review":
      return <ReviewMode material={material} cards={cards} serverData={data} />;
  }
}

// Teljes oldalbetöltés (nem kliensoldali navigáció), hogy a service worker döntse el: letöltött oldal vagy ez a nézet.
function A({ href, className, children, label }: { href: string; className?: string; children: ReactNode; label?: string }) {
  return (
    // eslint-disable-next-line @next/next/no-html-link-for-pages
    <a href={href} className={className} aria-label={label}>
      {children}
    </a>
  );
}

function Hub({ missing = false }: { missing?: boolean }) {
  const t = useTranslations("offline");
  const tn = useTranslations("nav");
  const tr = useTranslations("review");
  const [sets, setSets] = useState<OfflineSet[] | null>(null);
  useEffect(() => setSets(dedupeOffline(listOffline())), []);
  const links = [
    { href: "/", label: tn("home"), icon: Home },
    { href: "/library", label: tn("library"), icon: Library },
    { href: "/review", label: tr("todayTitle"), icon: CalendarClock },
    { href: "/stats", label: tn("stats"), icon: BarChart3 },
    { href: "/settings", label: tn("settings"), icon: Settings },
  ];
  return (
    <main className="mx-auto flex min-h-dvh max-w-xl flex-col gap-6 px-5 py-10">
      <div className="flex flex-col items-center gap-3 text-center">
        <WifiOff className="size-8 text-muted" aria-hidden />
        <h1 className="text-2xl font-extrabold">{t("title")}</h1>
        <p className="text-muted">{missing ? t("setMissing") : t("textSaved")}</p>
        <A href="/" className="inline-flex h-11 items-center rounded-full bg-primary px-5 font-semibold text-on-primary">
          {t("retry")}
        </A>
      </div>
      <nav className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        {links.map(({ href, label, icon: Icon }) => (
          <A key={href} href={href} className="flex items-center gap-2 rounded-2xl bg-surface p-3 font-semibold shadow-card hover:bg-surface-2">
            <Icon className="size-5 shrink-0 text-primary" aria-hidden />
            <span className="truncate">{label}</span>
          </A>
        ))}
      </nav>
      {sets === null ? null : (
        <section>
          <h2 className="mb-2 px-1 text-sm font-bold uppercase tracking-wider text-muted">{t("savedTitle")}</h2>
          {sets.length === 0 ? (
            <p className="rounded-2xl bg-surface p-4 text-muted shadow-card">{t("none")}</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {sets.map((s) => (
                <li key={s.id}>
                  <A href={`/sets/${s.id}`} className="flex w-full items-center justify-between gap-3 rounded-2xl bg-surface p-4 text-left shadow-card hover:bg-surface-2">
                    <span className="min-w-0">
                      <span className="block truncate font-semibold">{s.title}</span>
                      <span className="block truncate text-sm text-muted">
                        {t("cards", { count: s.cards.length })}
                        {s.groupName ? ` · ${s.groupName}` : ""}
                      </span>
                    </span>
                    <span className="shrink-0 font-semibold text-primary">{t("study")}</span>
                  </A>
                </li>
              ))}
            </ul>
          )}
          <p className="mt-3 px-1 text-xs text-muted">{t("savedNote")}</p>
        </section>
      )}
    </main>
  );
}

function SetOverview({ set }: { set: OfflineSet }) {
  const t = useTranslations("set");
  const to = useTranslations("offline");
  return (
    <main className="mx-auto flex min-h-dvh max-w-2xl flex-col gap-6 px-5 py-6">
      <div className="flex items-center gap-2">
        <A href="/" label={to("back")} className="flex size-11 items-center justify-center rounded-full hover:bg-surface-2">
          <ArrowLeft className="size-5" aria-hidden />
        </A>
        <span className="inline-flex items-center gap-1.5 rounded-full bg-surface-2 px-3 py-1 text-xs font-semibold text-muted">
          <WifiOff className="size-3.5" aria-hidden /> {to("title")}
        </span>
      </div>
      <header>
        <h1 className="text-2xl font-extrabold">{set.title}</h1>
        {set.groupName ? <p className="mt-1 text-sm text-muted">{set.groupName}</p> : null}
        {set.description ? <p className="mt-2 text-muted">{set.description}</p> : null}
      </header>
      <section>
        <h2 className="mb-2 px-1 text-sm font-bold uppercase tracking-wider text-muted">{t("modes")}</h2>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {MODES.map(({ key, icon: Icon }) => (
            <A key={key} href={`/sets/${set.id}/${key}`} className="flex items-center gap-2 rounded-2xl bg-surface p-4 font-semibold shadow-card hover:bg-surface-2">
              <Icon className="size-5 shrink-0 text-primary" aria-hidden />
              {t(key)}
            </A>
          ))}
        </div>
      </section>
      <section>
        <h2 className="mb-2 px-1 text-sm font-bold uppercase tracking-wider text-muted">{t("termsInSet", { count: set.cards.length })}</h2>
        <ul className="flex flex-col gap-2">
          {set.cards.map((c) => (
            <li key={c.id} className="grid grid-cols-2 gap-3 rounded-2xl bg-surface p-4 shadow-card">
              <span className="break-words font-semibold">{c.term}</span>
              <span className="break-words text-muted">{c.definition}</span>
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}
