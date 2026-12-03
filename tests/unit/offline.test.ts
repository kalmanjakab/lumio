import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Böngésző-környezet minimális utánzata (localStorage, window, document, navigator).
const mem = new Map<string, string>();
const localStorage = {
  getItem: (k: string) => (mem.has(k) ? mem.get(k)! : null),
  setItem: (k: string, v: string) => void mem.set(k, String(v)),
  removeItem: (k: string) => void mem.delete(k),
  key: (i: number) => [...mem.keys()][i] ?? null,
  get length() {
    return mem.size;
  },
};
const nav = { onLine: false };

type Outbox = typeof import("@/lib/client/outbox");
type Store = typeof import("@/lib/client/study-store");
type Sync = typeof import("@/lib/client/offline-sync");
let outbox: Outbox;
let store: Store;
let sync: Sync;

beforeAll(async () => {
  vi.stubGlobal("window", { localStorage, addEventListener() {}, removeEventListener() {}, dispatchEvent() {}, location: { origin: "http://x" } });
  vi.stubGlobal("document", { addEventListener() {}, visibilityState: "visible" });
  vi.stubGlobal("navigator", nav);
  outbox = await import("@/lib/client/outbox");
  store = await import("@/lib/client/study-store");
  sync = await import("@/lib/client/offline-sync");
});

beforeEach(() => {
  mem.clear();
  nav.onLine = false;
});

const M = "11111111-1111-1111-1111-111111111111";
const base = () => ({ modeSettings: {}, studyState: { flashcards: { index: 0 } }, progress: {}, starred: [], tests: [], matchBestMs: null, srs: {}, loadedAt: Date.now() - 1000 });

describe("Offline várólista", () => {
  it("net nélkül megtartja a változásokat, és a tanulási állapotból csak a legutolsót", () => {
    outbox.enqueue("/api/me/study-state", { materialId: M, mode: "flashcards", state: { index: 1 } }, "PUT");
    outbox.enqueue("/api/me/study-state", { materialId: M, mode: "flashcards", state: { index: 2 } }, "PUT");
    outbox.enqueue("/api/me/starred", { materialId: M, cardId: "c1", starred: true });
    expect(outbox.pendingCount()).toBe(2);
  });

  it("a szerver adataira rárakja a még el nem küldött változásokat", () => {
    outbox.enqueue("/api/me/study-state", { materialId: M, mode: "flashcards", state: { index: 5 } }, "PUT");
    outbox.enqueue("/api/me/starred", { materialId: M, cardId: "c1", starred: true });
    outbox.enqueue("/api/me/progress", { materialId: M, updates: [{ cardId: "c1", level: 2, streak: 1, wrongDelta: 1 }] });
    outbox.enqueue("/api/me/match-times", { materialId: M, ms: 12000 });
    outbox.enqueue("/api/me/study-state", { materialId: "other", mode: "flashcards", state: { index: 9 } }, "PUT");
    const d = store.withLocalChanges(M, base());
    expect(d.studyState.flashcards).toEqual({ index: 5 });
    expect(d.starred).toEqual(["c1"]);
    expect(d.progress.c1).toMatchObject({ level: 2, streak: 1, wrong: 1 });
    expect(d.matchBestMs).toBe(12000);
  });

  it("net visszatértekor sorban elküldi, és a régebbi elküldött változást nem rakja rá újra", async () => {
    outbox.enqueue("/api/me/study-state", { materialId: M, mode: "flashcards", state: { index: 3 } }, "PUT");
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    nav.onLine = true;
    await outbox.flushOutbox();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(outbox.pendingCount()).toBe(0);
    // Az oldal az elküldés UTÁN töltődött be: a szerver már tudja, nincs mit rárakni.
    expect(store.withLocalChanges(M, { ...base(), loadedAt: Date.now() + 1000 }).studyState.flashcards).toEqual({ index: 0 });
    // Gyorsítótárból nyitott, régebbi oldal: a helyi napló alapján a friss állapot látszik.
    expect(store.withLocalChanges(M, { ...base(), loadedAt: 0 }).studyState.flashcards).toEqual({ index: 3 });
  });

  it("hálózati hibánál megtartja a tételt, hibás kérésnél (4xx) eldobja", async () => {
    nav.onLine = true;
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("offline"))));
    outbox.enqueue("/api/me/starred", { materialId: M, cardId: "c2", starred: true });
    await outbox.flushOutbox();
    expect(outbox.pendingCount()).toBe(1);
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"error":"forbidden"}', { status: 403, headers: { "Content-Type": "application/json" } })));
    await outbox.flushOutbox();
    expect(outbox.pendingCount()).toBe(0);
  });
});

describe("Offline előtöltés", () => {
  it("az alapoldalakat és a készletek tanulási módjait listázza, felső korláttal", () => {
    const pages = sync.pagesFor(["a", "b"]);
    expect(pages).toContain("/");
    expect(pages).toContain("/library");
    expect(pages).toContain("/sets/a");
    expect(pages).toContain("/sets/b/dictation");
    const many = sync.pagesFor(Array.from({ length: 200 }, (_, i) => `s${i}`));
    expect(many.length).toBeLessThanOrEqual(450);
    expect(many).toContain("/sets/s0/match");
    expect(many).not.toContain("/sets/s100/match");
  });
});

describe("Offline készletlista", () => {
  it("az azonos tartalmú készletet csak egyszer mutatja (a saját példány marad), a tanulási adatot is eltárolja", async () => {
    const off = await import("@/lib/client/offline");
    const cards = [
      { id: "c1", term: "dog", definition: "kutya" },
      { id: "c2", term: "cat", definition: "macska" },
    ];
    const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    off.replaceOffline(
      [
        { id: A, title: "Unit 4", termLang: "en", definitionLang: "hu", isOwn: false, cards },
        { id: B, title: "Unit 4", termLang: "en", definitionLang: "hu", isOwn: true, cards: cards.map((c, i) => ({ ...c, id: `d${i}` })) },
        { id: C, title: "Unit 4", termLang: "en", definitionLang: "hu", cards: [cards[0]!] },
      ],
      { [B]: { ...base(), starred: ["d0"] } },
    );
    const list = off.dedupeOffline(off.listOffline()).map((s) => s.id);
    expect(list.sort()).toEqual([B, C].sort());
    expect(off.readOfflineData(B)?.starred).toEqual(["d0"]);
    // Ami kikerül a csomagból, annak az adata is törlődik.
    off.replaceOffline([{ id: C, title: "Unit 4", termLang: "en", definitionLang: "hu", cards }]);
    expect(off.readOfflineData(B)).toBeNull();
    expect(off.listOffline().map((s) => s.id)).toEqual([C]);
  });
});
