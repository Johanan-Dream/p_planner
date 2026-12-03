import { createHash } from "node:crypto";
import { eq, asc, desc, inArray } from "drizzle-orm";
import {
  db,
  pool,
  travelRegionsTable,
  travelPlacesTable,
  travelRoutesTable,
  travelSeasonalCacheTable,
  travelOfficialCacheTable,
  travelPlanHistoryTable,
  type TravelRegionRow,
  type TravelPlaceRow,
  type StoredHours,
  type StoredReview,
  type StoredSeasonalEvent,
} from "@workspace/db";
import type {
  TravelRegion,
  TravelPlace,
  TravelLeg,
  TravelCustomPlaceInput,
  TravelOfficialResult,
  TravelPlan,
  TravelInput,
  TravelSeasonalEvent,
} from "@workspace/api-zod";
import { seedRegions, seedPlaces, type SeedRegion, type SeedPlace } from "./catalog";
import { attachOfficial } from "./official";

const ROUTE_TTL_OK = 7 * 24 * 3_600_000;
const ROUTE_TTL_ERR = 5 * 60_000;
export const AI_TIPS_TTL = 30 * 24 * 3_600_000;
export const SEASONAL_TTL = 3 * 24 * 3_600_000;
export const OFFICIAL_TTL = 24 * 3_600_000;
export const PLAN_CACHE_TTL = 24 * 3_600_000;

let tablesReady = false;
let tablesInitializing: Promise<void> | undefined;
let regionsSeeded = false;
let regionsSeeding: Promise<void> | undefined;
let regionsCache: { rows: TravelRegionRow[]; expiresAt: number } | undefined;
let seedsSynced = false;
let seedsSyncing: Promise<void> | undefined;

const REGIONS_CACHE_TTL = 60_000;

const BOOTSTRAP_SQL = `
CREATE TABLE IF NOT EXISTS "travel_regions" (
  "id" text PRIMARY KEY NOT NULL,
  "name" text NOT NULL UNIQUE,
  "country" text DEFAULT '일본' NOT NULL,
  "center_lat" double precision NOT NULL,
  "center_lng" double precision NOT NULL,
  "search_radius" integer DEFAULT 25000 NOT NULL,
  "bounds" jsonb NOT NULL,
  "address_pattern" text,
  "area_rules" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "seasonal_focus" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "sort_order" integer DEFAULT 100 NOT NULL,
  "is_active" boolean DEFAULT true NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE IF NOT EXISTS "travel_places" (
  "id" text PRIMARY KEY NOT NULL,
  "source" text DEFAULT 'curated' NOT NULL,
  "region" text DEFAULT '오사카' NOT NULL,
  "area" text NOT NULL,
  "category" text NOT NULL,
  "name" text NOT NULL,
  "description" text NOT NULL,
  "search_query" text NOT NULL,
  "tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "default_stay_minutes" integer DEFAULT 60 NOT NULL,
  "google_id" text,
  "lat" double precision,
  "lng" double precision,
  "address" text,
  "maps_url" text,
  "website_url" text,
  "rating" double precision,
  "user_rating_count" integer,
  "photo_name" text,
  "photo_authors" jsonb,
  "opening_hours" jsonb,
  "current_hours" jsonb,
  "reviews" jsonb,
  "ai_tips" jsonb,
  "ai_tips_checked_at" timestamp with time zone,
  "business_status" text,
  "google_error" text,
  "google_checked_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE IF NOT EXISTS "travel_routes" (
  "cache_key" text PRIMARY KEY NOT NULL,
  "from_id" text NOT NULL,
  "to_id" text NOT NULL,
  "status" text NOT NULL,
  "distance_meters" integer,
  "duration_seconds" integer,
  "polyline" text,
  "error" text,
  "checked_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE IF NOT EXISTS "travel_seasonal_cache" (
  "cache_key" text PRIMARY KEY NOT NULL,
  "year_month" text NOT NULL,
  "regions" jsonb NOT NULL,
  "season_summary" text NOT NULL,
  "events" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "checked_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE IF NOT EXISTS "travel_official_cache" (
  "cache_key" text PRIMARY KEY NOT NULL,
  "place_id" text NOT NULL,
  "requested_dates" jsonb NOT NULL,
  "result" jsonb NOT NULL,
  "checked_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE IF NOT EXISTS "travel_plan_history" (
  "input_hash" text PRIMARY KEY NOT NULL,
  "input" jsonb NOT NULL,
  "plan" jsonb NOT NULL,
  "ai_generated" boolean DEFAULT false NOT NULL,
  "checked_at" timestamp with time zone DEFAULT now() NOT NULL
);
`;

export async function ensureTables(): Promise<void> {
  if (!pool || tablesReady) return;
  if (tablesInitializing) {
    await tablesInitializing;
    return;
  }
  tablesInitializing = (async () => {
    await pool.query(BOOTSTRAP_SQL);
    tablesReady = true;
  })();
  try {
    await tablesInitializing;
  } finally {
    tablesInitializing = undefined;
  }
}

// Fallback in-memory stores used only when DATABASE_URL is not configured.
const memRegions = new Map<string, TravelRegionRow>();
const memPlaces = new Map<string, TravelPlaceRow>();
const memRoutes = new Map<string, { leg: TravelLeg; checkedAt: number }>();
const memSeasonal = new Map<string, { seasonSummary: string; events: TravelSeasonalEvent[]; checkedAt: number }>();
const memOfficial = new Map<string, { placeId: string; result: TravelOfficialResult; checkedAt: number }>();
const memPlans = new Map<string, { plan: TravelPlan; checkedAt: number }>();

function seedRegionToRow(seed: SeedRegion): TravelRegionRow {
  const now = new Date();
  return {
    id: seed.id,
    name: seed.name,
    country: seed.country,
    centerLat: seed.centerLat,
    centerLng: seed.centerLng,
    searchRadius: seed.searchRadius,
    bounds: seed.bounds,
    addressPattern: seed.addressPattern,
    areaRules: seed.areaRules,
    seasonalFocus: seed.seasonalFocus,
    sortOrder: seed.sortOrder,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  };
}

export function rowToTravelRegion(row: TravelRegionRow): TravelRegion {
  return {
    id: row.id,
    name: row.name,
    country: row.country,
    centerLat: row.centerLat,
    centerLng: row.centerLng,
    searchRadius: row.searchRadius,
    sortOrder: row.sortOrder,
  };
}

export async function ensureInitialRegions(): Promise<void> {
  if (regionsSeeded) return;
  if (regionsSeeding) {
    await regionsSeeding;
    return;
  }
  regionsSeeding = (async () => {
    if (!db) {
      if (memRegions.size === 0) {
        for (const seed of seedRegions) memRegions.set(seed.id, seedRegionToRow(seed));
      }
      regionsSeeded = true;
      return;
    }
    await ensureTables();
    const existing = await db.select({ id: travelRegionsTable.id }).from(travelRegionsTable).limit(1);
    if (existing.length === 0) {
      const now = new Date();
      for (const seed of seedRegions) {
        await db
          .insert(travelRegionsTable)
          .values({
            id: seed.id,
            name: seed.name,
            country: seed.country,
            centerLat: seed.centerLat,
            centerLng: seed.centerLng,
            searchRadius: seed.searchRadius,
            bounds: seed.bounds,
            addressPattern: seed.addressPattern,
            areaRules: seed.areaRules,
            seasonalFocus: seed.seasonalFocus,
            sortOrder: seed.sortOrder,
            isActive: true,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoNothing();
      }
    }
    regionsSeeded = true;
  })();
  try {
    await regionsSeeding;
  } finally {
    regionsSeeding = undefined;
  }
}

export async function listActiveRegions(bypassCache = false): Promise<TravelRegionRow[]> {
  await ensureInitialRegions();
  if (!db) {
    return [...memRegions.values()]
      .filter(r => r.isActive)
      .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
  }
  const now = Date.now();
  if (!bypassCache && regionsCache && regionsCache.expiresAt > now) {
    return regionsCache.rows;
  }
  const rows = await db
    .select()
    .from(travelRegionsTable)
    .where(eq(travelRegionsTable.isActive, true))
    .orderBy(asc(travelRegionsTable.sortOrder), asc(travelRegionsTable.name));
  regionsCache = { rows, expiresAt: now + REGIONS_CACHE_TTL };
  return rows;
}

function seedToRow(seed: SeedPlace): TravelPlaceRow {
  const now = new Date();
  return {
    id: seed.id,
    source: "curated",
    region: seed.region,
    area: seed.area,
    category: seed.category,
    name: seed.name,
    description: seed.description,
    searchQuery: seed.search,
    tags: seed.tags,
    defaultStayMinutes: seed.defaultStayMinutes,
    googleId: null,
    lat: null,
    lng: null,
    address: null,
    mapsUrl: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(seed.search)}`,
    websiteUrl: null,
    rating: null,
    userRatingCount: null,
    photoName: null,
    photoAuthors: null,
    openingHours: null,
    currentHours: null,
    reviews: null,
    aiTips: null,
    aiTipsCheckedAt: null,
    businessStatus: null,
    googleError: null,
    googleCheckedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

export function rowToTravelPlace(row: TravelPlaceRow): TravelPlace {
  const base: TravelPlace = {
    id: row.id,
    name: row.name,
    region: row.region,
    source: row.source === "search" ? "search" : "curated",
    area: row.area,
    category: row.category,
    description: row.description,
    tags: Array.isArray(row.tags) ? row.tags : [],
    defaultStayMinutes: row.defaultStayMinutes ?? 60,
    ...(row.googleId ? { googleId: row.googleId } : {}),
    ...(row.lat != null ? { lat: row.lat } : {}),
    ...(row.lng != null ? { lng: row.lng } : {}),
    ...(row.address ? { address: row.address } : {}),
    ...(row.mapsUrl
      ? { mapsUrl: row.mapsUrl }
      : { mapsUrl: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(row.searchQuery)}` }),
    ...(row.websiteUrl ? { websiteUrl: row.websiteUrl } : {}),
    ...(row.rating != null ? { rating: row.rating } : {}),
    ...(row.userRatingCount != null ? { userRatingCount: row.userRatingCount } : {}),
    ...(row.photoName
      ? {
          photoUrl: `/api/travel/photo/${encodeURIComponent(row.id)}`,
          ...(row.photoAuthors?.length ? { photoAuthors: row.photoAuthors } : {}),
        }
      : {}),
    ...(row.openingHours ? { openingHours: row.openingHours } : {}),
    ...(row.currentHours ? { currentHours: row.currentHours } : {}),
    ...(row.reviews?.length ? { reviews: row.reviews } : {}),
    ...(row.googleCheckedAt ? { checkedAt: row.googleCheckedAt.toISOString() } : {}),
    ...(row.businessStatus ? { businessStatus: row.businessStatus } : {}),
    ...(row.googleError ? { error: row.googleError } : {}),
  };
  return attachOfficial(base);
}

export async function ensureCuratedSeeds(): Promise<void> {
  if (seedsSynced) return;
  if (seedsSyncing) {
    await seedsSyncing;
    return;
  }
  seedsSyncing = (async () => {
    if (!db) {
      if (memPlaces.size === 0) {
        for (const seed of seedPlaces) memPlaces.set(seed.id, seedToRow(seed));
      }
      seedsSynced = true;
      return;
    }
    await ensureTables();
    // Seed initial curated places only when travel_places is empty so DB edits are preserved.
    const existing = await db.select({ id: travelPlacesTable.id }).from(travelPlacesTable).limit(1);
    if (existing.length === 0) {
      const now = new Date();
      for (const seed of seedPlaces) {
        await db
          .insert(travelPlacesTable)
          .values({
            id: seed.id,
            source: "curated",
            region: seed.region,
            area: seed.area,
            category: seed.category,
            name: seed.name,
            description: seed.description,
            searchQuery: seed.search,
            tags: seed.tags,
            defaultStayMinutes: seed.defaultStayMinutes,
            mapsUrl: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(seed.search)}`,
            updatedAt: now,
          })
          .onConflictDoNothing();
      }
    }
    seedsSynced = true;
  })();
  try {
    await seedsSyncing;
  } finally {
    seedsSyncing = undefined;
  }
}

export async function listStoredPlaces(): Promise<TravelPlaceRow[]> {
  await ensureCuratedSeeds();
  const seedOrder = new Map(seedPlaces.map((s, i) => [s.id, i]));
  const rows = db
    ? await db.select().from(travelPlacesTable).orderBy(desc(travelPlacesTable.createdAt))
    : [...memPlaces.values()];
  return rows.sort((a, b) => {
    const ai = seedOrder.get(a.id);
    const bi = seedOrder.get(b.id);
    if (ai !== undefined && bi !== undefined) return ai - bi;
    if (ai !== undefined) return -1;
    if (bi !== undefined) return 1;
    return b.createdAt.getTime() - a.createdAt.getTime();
  });
}

export async function getStoredPlace(id: string): Promise<TravelPlaceRow | undefined> {
  await ensureCuratedSeeds();
  if (!db) return memPlaces.get(id);
  const rows = await db.select().from(travelPlacesTable).where(eq(travelPlacesTable.id, id)).limit(1);
  return rows[0];
}

export async function getStoredPlacesByIds(ids: string[]): Promise<TravelPlaceRow[]> {
  if (!ids.length) return [];
  await ensureCuratedSeeds();
  if (!db) return ids.map(id => memPlaces.get(id)).filter((r): r is TravelPlaceRow => !!r);
  return db.select().from(travelPlacesTable).where(inArray(travelPlacesTable.id, ids));
}

export async function findStoredPlaceByGoogleId(googleId: string): Promise<TravelPlaceRow | undefined> {
  await ensureCuratedSeeds();
  if (!db) return [...memPlaces.values()].find(r => r.googleId === googleId);
  const rows = await db
    .select()
    .from(travelPlacesTable)
    .where(eq(travelPlacesTable.googleId, googleId))
    .limit(1);
  return rows[0];
}

export type PlaceEnrichmentUpdate = {
  googleId?: string | null;
  lat?: number | null;
  lng?: number | null;
  address?: string | null;
  mapsUrl?: string | null;
  websiteUrl?: string | null;
  rating?: number | null;
  userRatingCount?: number | null;
  photoName?: string | null;
  photoAuthors?: string[] | null;
  openingHours?: StoredHours | null;
  currentHours?: StoredHours | null;
  reviews?: StoredReview[] | null;
  businessStatus?: string | null;
  googleError?: string | null;
  googleCheckedAt: Date;
};

export async function savePlaceEnrichment(id: string, update: PlaceEnrichmentUpdate): Promise<TravelPlaceRow | undefined> {
  const now = new Date();
  if (!db) {
    const existing = memPlaces.get(id);
    if (!existing) return undefined;
    const merged: TravelPlaceRow = {
      ...existing,
      ...update,
      updatedAt: now,
    };
    memPlaces.set(id, merged);
    return merged;
  }
  const [updated] = await db
    .update(travelPlacesTable)
    .set({
      ...update,
      updatedAt: now,
    })
    .where(eq(travelPlacesTable.id, id))
    .returning();
  return updated;
}

export async function upsertCustomPlace(input: TravelCustomPlaceInput): Promise<TravelPlaceRow> {
  await ensureCuratedSeeds();
  const existing = await findStoredPlaceByGoogleId(input.googleId);
  const now = new Date();
  if (existing) {
    if (!db) return existing;
    const [updated] = await db
      .update(travelPlacesTable)
      .set({
        lat: input.lat ?? existing.lat,
        lng: input.lng ?? existing.lng,
        address: input.address ?? existing.address,
        mapsUrl: input.mapsUrl ?? existing.mapsUrl,
        websiteUrl: input.websiteUrl ?? existing.websiteUrl,
        rating: input.rating ?? existing.rating,
        userRatingCount: input.userRatingCount ?? existing.userRatingCount,
        photoName: input.photoName ?? existing.photoName,
        photoAuthors: input.photoAuthors ?? existing.photoAuthors,
        openingHours: (input.openingHours as StoredHours | undefined) ?? existing.openingHours,
        currentHours: (input.currentHours as StoredHours | undefined) ?? existing.currentHours,
        businessStatus: input.businessStatus ?? existing.businessStatus,
        googleCheckedAt: now,
        googleError: null,
        updatedAt: now,
      })
      .where(eq(travelPlacesTable.id, existing.id))
      .returning();
    return updated ?? existing;
  }

  const hash = createHash("sha1").update(input.googleId).digest("hex").slice(0, 10);
  const id = `gp-${hash}`;
  const defaultStay =
    input.category === "카페" ? 60
      : input.category === "맛집" ? 75
        : input.category === "테마파크·체험" ? 120
          : input.category === "온천·휴식" ? 120
            : 60;

  const rowValues = {
    id,
    source: "search",
    region: input.region,
    area: input.area,
    category: input.category,
    name: input.name,
    description: input.description || `${input.area} · Google 검색으로 추가한 장소`,
    searchQuery: `${input.name} ${input.region}`,
    tags: [input.region, input.area, input.category, "직접추가"],
    defaultStayMinutes: defaultStay,
    googleId: input.googleId,
    lat: input.lat ?? null,
    lng: input.lng ?? null,
    address: input.address ?? null,
    mapsUrl: input.mapsUrl ?? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(input.name)}`,
    websiteUrl: input.websiteUrl ?? null,
    rating: input.rating ?? null,
    userRatingCount: input.userRatingCount ?? null,
    photoName: input.photoName ?? null,
    photoAuthors: input.photoAuthors ?? null,
    openingHours: (input.openingHours as StoredHours | undefined) ?? null,
    currentHours: (input.currentHours as StoredHours | undefined) ?? null,
    reviews: null,
    aiTips: null,
    aiTipsCheckedAt: null,
    businessStatus: input.businessStatus ?? null,
    googleError: null,
    googleCheckedAt: now,
    createdAt: now,
    updatedAt: now,
  };

  if (!db) {
    memPlaces.set(id, rowValues);
    return rowValues;
  }
  const [inserted] = await db
    .insert(travelPlacesTable)
    .values(rowValues)
    .onConflictDoUpdate({
      target: travelPlacesTable.id,
      set: {
        name: rowValues.name,
        address: rowValues.address,
        lat: rowValues.lat,
        lng: rowValues.lng,
        rating: rowValues.rating,
        userRatingCount: rowValues.userRatingCount,
        photoName: rowValues.photoName,
        photoAuthors: rowValues.photoAuthors,
        openingHours: rowValues.openingHours,
        currentHours: rowValues.currentHours,
        businessStatus: rowValues.businessStatus,
        googleCheckedAt: now,
        updatedAt: now,
      },
    })
    .returning();
  return inserted;
}

export async function getCachedRoute(cacheKey: string): Promise<TravelLeg | null> {
  const now = Date.now();
  if (!db) {
    const entry = memRoutes.get(cacheKey);
    if (!entry) return null;
    const ttl = entry.leg.status === "connected" ? ROUTE_TTL_OK : ROUTE_TTL_ERR;
    return now - entry.checkedAt < ttl ? entry.leg : null;
  }
  await ensureTables();
  const rows = await db
    .select()
    .from(travelRoutesTable)
    .where(eq(travelRoutesTable.cacheKey, cacheKey))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  const ttl = row.status === "connected" ? ROUTE_TTL_OK : ROUTE_TTL_ERR;
  if (now - row.checkedAt.getTime() >= ttl) return null;
  return {
    fromId: row.fromId,
    toId: row.toId,
    status: row.status,
    ...(row.distanceMeters != null ? { distanceMeters: row.distanceMeters } : {}),
    ...(row.durationSeconds != null ? { durationSeconds: row.durationSeconds } : {}),
    ...(row.polyline ? { polyline: row.polyline } : {}),
    ...(row.error ? { error: row.error } : {}),
  };
}

export async function saveCachedRoute(leg: TravelLeg): Promise<void> {
  const cacheKey = `${leg.fromId}:${leg.toId}`;
  const now = new Date();
  if (!db) {
    memRoutes.set(cacheKey, { leg, checkedAt: now.getTime() });
    return;
  }
  await ensureTables();
  await db
    .insert(travelRoutesTable)
    .values({
      cacheKey,
      fromId: leg.fromId,
      toId: leg.toId,
      status: leg.status,
      distanceMeters: leg.distanceMeters ?? null,
      durationSeconds: leg.durationSeconds ?? null,
      polyline: leg.polyline ?? null,
      error: leg.error ?? null,
      checkedAt: now,
    })
    .onConflictDoUpdate({
      target: travelRoutesTable.cacheKey,
      set: {
        status: leg.status,
        distanceMeters: leg.distanceMeters ?? null,
        durationSeconds: leg.durationSeconds ?? null,
        polyline: leg.polyline ?? null,
        error: leg.error ?? null,
        checkedAt: now,
      },
    });
}

export async function getFreshPlaceAiTips(): Promise<Map<string, string[]>> {
  const rows = await listStoredPlaces();
  const now = Date.now();
  const map = new Map<string, string[]>();
  for (const r of rows) {
    if (
      r.aiTips?.length &&
      r.aiTipsCheckedAt &&
      now - r.aiTipsCheckedAt.getTime() < AI_TIPS_TTL
    ) {
      map.set(r.id, r.aiTips);
    }
  }
  return map;
}

export async function savePlaceAiTips(entries: Array<{ id: string; tips: string[] }>): Promise<void> {
  if (!entries.length) return;
  const now = new Date();
  for (const { id, tips } of entries) {
    const clean = tips.map(t => t.trim()).filter(Boolean).slice(0, 3);
    if (!clean.length) continue;
    if (!db) {
      const cur = memPlaces.get(id);
      if (cur) memPlaces.set(id, { ...cur, aiTips: clean, aiTipsCheckedAt: now, updatedAt: now });
      continue;
    }
    await db
      .update(travelPlacesTable)
      .set({ aiTips: clean, aiTipsCheckedAt: now, updatedAt: now })
      .where(eq(travelPlacesTable.id, id));
  }
}

export async function getCachedSeasonal(
  cacheKey: string,
): Promise<{ seasonSummary: string; events: TravelSeasonalEvent[]; checkedAt: string } | null> {
  const now = Date.now();
  if (!db) {
    const entry = memSeasonal.get(cacheKey);
    if (!entry || now - entry.checkedAt >= SEASONAL_TTL) return null;
    return {
      seasonSummary: entry.seasonSummary,
      events: entry.events,
      checkedAt: new Date(entry.checkedAt).toISOString(),
    };
  }
  await ensureTables();
  const rows = await db
    .select()
    .from(travelSeasonalCacheTable)
    .where(eq(travelSeasonalCacheTable.cacheKey, cacheKey))
    .limit(1);
  const row = rows[0];
  if (!row || now - row.checkedAt.getTime() >= SEASONAL_TTL) return null;
  return {
    seasonSummary: row.seasonSummary,
    events: (row.events ?? []) as TravelSeasonalEvent[],
    checkedAt: row.checkedAt.toISOString(),
  };
}

export async function saveCachedSeasonal(
  cacheKey: string,
  yearMonth: string,
  regions: string[],
  value: { seasonSummary: string; events: TravelSeasonalEvent[] },
): Promise<void> {
  const now = new Date();
  if (!db) {
    memSeasonal.set(cacheKey, {
      seasonSummary: value.seasonSummary,
      events: value.events,
      checkedAt: now.getTime(),
    });
    return;
  }
  await ensureTables();
  await db
    .insert(travelSeasonalCacheTable)
    .values({
      cacheKey,
      yearMonth,
      regions,
      seasonSummary: value.seasonSummary,
      events: value.events as StoredSeasonalEvent[],
      checkedAt: now,
    })
    .onConflictDoUpdate({
      target: travelSeasonalCacheTable.cacheKey,
      set: {
        yearMonth,
        regions,
        seasonSummary: value.seasonSummary,
        events: value.events as StoredSeasonalEvent[],
        checkedAt: now,
      },
    });
}

export async function getCachedOfficial(cacheKey: string): Promise<TravelOfficialResult | null> {
  const now = Date.now();
  if (!db) {
    const entry = memOfficial.get(cacheKey);
    if (!entry || now - entry.checkedAt >= OFFICIAL_TTL) return null;
    return { ...entry.result, cached: true };
  }
  await ensureTables();
  const rows = await db
    .select()
    .from(travelOfficialCacheTable)
    .where(eq(travelOfficialCacheTable.cacheKey, cacheKey))
    .limit(1);
  const row = rows[0];
  if (!row || now - row.checkedAt.getTime() >= OFFICIAL_TTL) return null;
  return { ...(row.result as unknown as TravelOfficialResult), cached: true };
}

export async function listFreshOfficialResults(): Promise<Map<string, TravelOfficialResult>> {
  const now = Date.now();
  const out = new Map<string, TravelOfficialResult>();
  if (!db) {
    for (const entry of memOfficial.values()) {
      if (now - entry.checkedAt < OFFICIAL_TTL) out.set(entry.placeId, { ...entry.result, cached: true });
    }
    return out;
  }
  await ensureTables();
  const rows = await db
    .select()
    .from(travelOfficialCacheTable)
    .orderBy(desc(travelOfficialCacheTable.checkedAt));
  for (const row of rows) {
    if (now - row.checkedAt.getTime() >= OFFICIAL_TTL) continue;
    if (!out.has(row.placeId)) out.set(row.placeId, { ...(row.result as unknown as TravelOfficialResult), cached: true });
  }
  return out;
}

export async function saveCachedOfficial(
  cacheKey: string,
  placeId: string,
  requestedDates: string[],
  result: TravelOfficialResult,
): Promise<void> {
  const now = new Date();
  if (!db) {
    memOfficial.set(cacheKey, { placeId, result, checkedAt: now.getTime() });
    return;
  }
  await ensureTables();
  await db
    .insert(travelOfficialCacheTable)
    .values({
      cacheKey,
      placeId,
      requestedDates,
      result: result as unknown as Record<string, unknown>,
      checkedAt: now,
    })
    .onConflictDoUpdate({
      target: travelOfficialCacheTable.cacheKey,
      set: {
        requestedDates,
        result: result as unknown as Record<string, unknown>,
        checkedAt: now,
      },
    });
}

export function computePlanInputHash(
  input: TravelInput,
  aiMeta?: { provider: string; model: string; effort: string },
): string {
  const normalized = {
    startDate: input.startDate,
    endDate: input.endDate,
    spontaneity: input.spontaneity,
    selectedIds: [...input.selectedIds].sort(),
    requiredIds: [...input.requiredIds].sort(),
    excludedIds: [...(input.excludedIds ?? [])].sort(),
    includeRecommendations: Boolean(input.includeRecommendations),
    tripNote: (input.tripNote ?? "").trim(),
    activityStart: input.activityStart ?? "09:00",
    activityEnd: input.activityEnd ?? "21:00",
    preferences: Object.fromEntries(
      Object.entries(input.preferences ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    ),
    ...(aiMeta ? { ai: aiMeta } : {}),
  };
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

export async function getCachedPlan(inputHash: string): Promise<TravelPlan | null> {
  const now = Date.now();
  if (!db) {
    const entry = memPlans.get(inputHash);
    if (!entry || now - entry.checkedAt >= PLAN_CACHE_TTL) return null;
    return entry.plan;
  }
  await ensureTables();
  const rows = await db
    .select()
    .from(travelPlanHistoryTable)
    .where(eq(travelPlanHistoryTable.inputHash, inputHash))
    .limit(1);
  const row = rows[0];
  if (!row || now - row.checkedAt.getTime() >= PLAN_CACHE_TTL) return null;
  return row.plan as unknown as TravelPlan;
}

export async function saveCachedPlan(
  inputHash: string,
  input: TravelInput,
  plan: TravelPlan,
): Promise<void> {
  const now = new Date();
  if (!db) {
    memPlans.set(inputHash, { plan, checkedAt: now.getTime() });
    return;
  }
  await ensureTables();
  await db
    .insert(travelPlanHistoryTable)
    .values({
      inputHash,
      input: input as unknown as Record<string, unknown>,
      plan: plan as unknown as Record<string, unknown>,
      aiGenerated: Boolean(plan.aiGenerated),
      checkedAt: now,
    })
    .onConflictDoUpdate({
      target: travelPlanHistoryTable.inputHash,
      set: {
        input: input as unknown as Record<string, unknown>,
        plan: plan as unknown as Record<string, unknown>,
        aiGenerated: Boolean(plan.aiGenerated),
        checkedAt: now,
      },
    });
}

export async function dbHealthSummary(): Promise<{ ok: boolean; count: number; enriched: number; custom: number }> {
  if (!db) return { ok: false, count: memPlaces.size, enriched: 0, custom: 0 };
  const rows = await listStoredPlaces();
  return {
    ok: true,
    count: rows.length,
    enriched: rows.filter(r => Boolean(r.googleId)).length,
    custom: rows.filter(r => r.source === "search").length,
  };
}
