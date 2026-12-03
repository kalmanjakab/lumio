import { asc, inArray } from "drizzle-orm";
import { db, schema } from "@/lib/db";
import { ApiError, json, route } from "@/lib/server/http";
import { getViewer } from "@/lib/server/auth";
import { getRecentForUser, listAccessibleMaterials } from "@/lib/server/data";
import { consume } from "@/lib/server/ratelimit";

export const dynamic = "force-dynamic";

const MAX_SETS = 150;
const MAX_CARDS_TOTAL = 25_000;

/**
 * Offline csomag: minden készlet, amihez a néző hozzáfér (nyilvános, megnyitott csoport, saját),
 * a kártyáikkal együtt. Az app ebből tölti fel az eszköz helyi tárolóját, hogy net nélkül is lehessen tanulni.
 * Sorrend: a legutóbb tanultak, a sajátok, a csoportok készletei, végül a nyilvánosak.
 */
export const GET = route(async (req) => {
  const viewer = await getViewer();
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  const rl = await consume(`offline-sets:${viewer.kind === "user" ? viewer.user.id : ip}`, 30, 3600);
  if (!rl.allowed) throw new ApiError(429, "too_many_requests", { retryAfter: rl.retryAfterSec });

  const [materials, recent] = await Promise.all([listAccessibleMaterials(), viewer.kind === "user" ? getRecentForUser(viewer.user.id, 30) : Promise.resolve([])]);
  const rank = new Map(recent.map((r, i) => [r.materialId, i]));
  const score = (m: (typeof materials)[number]) => (rank.has(m.id) ? rank.get(m.id)! : m.isOwn ? 1000 : m.groupId ? 2000 : 3000);
  const ordered = materials
    .map((m, i) => ({ m, i }))
    .sort((a, b) => score(a.m) - score(b.m) || a.i - b.i)
    .map((x) => x.m)
    .filter((m) => m.cardCount > 0)
    .slice(0, MAX_SETS);

  const ids = ordered.map((m) => m.id);
  const cards = ids.length
    ? await db
        .select({ id: schema.cards.id, materialId: schema.cards.materialId, term: schema.cards.term, definition: schema.cards.definition, imageId: schema.cards.imageId })
        .from(schema.cards)
        .where(inArray(schema.cards.materialId, ids))
        .orderBy(asc(schema.cards.position), asc(schema.cards.createdAt))
    : [];
  const byMaterial = new Map<string, { id: string; term: string; definition: string; imageId: string | null }[]>();
  for (const c of cards) {
    const list = byMaterial.get(c.materialId) ?? [];
    list.push({ id: c.id, term: c.term, definition: c.definition, imageId: c.imageId });
    byMaterial.set(c.materialId, list);
  }

  let total = 0;
  const sets = [];
  for (const m of ordered) {
    const list = byMaterial.get(m.id) ?? [];
    if (total + list.length > MAX_CARDS_TOTAL) break;
    total += list.length;
    sets.push({ id: m.id, title: m.title, termLang: m.termLang, definitionLang: m.definitionLang, groupId: m.groupId, isOwn: m.isOwn, cards: list });
  }
  return json({ sets });
});
