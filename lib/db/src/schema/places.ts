import {
  pgTable,
  text,
  integer,
  boolean,
  doublePrecision,
  jsonb,
  timestamp,
} from "drizzle-orm/pg-core";

export type StoredPeriodPoint = {
  day?: number;
  hour?: number;
  minute?: number;
  date?: { year?: number; month?: number; day?: number };
};

export type StoredHours = {
  weekdayDescriptions?: string[];
  periods?: Array<{
    open?: StoredPeriodPoint;
    close?: StoredPeriodPoint;
  }>;
};

export type StoredReview = {
  text: string;
  rating?: number;
  publishTime?: string;
  author?: string;
};

export const travelPlacesTable = pgTable("travel_places", {
  id: text("id").primaryKey(),
  source: text("source").notNull().default("curated"),
  region: text("region").notNull().default("오사카"),
  area: text("area").notNull(),
  category: text("category").notNull(),
  name: text("name").notNull(),
  description: text("description").notNull(),
  searchQuery: text("search_query").notNull(),
  tags: jsonb("tags").$type<string[]>().notNull().default([]),
  defaultStayMinutes: integer("default_stay_minutes").notNull().default(60),
  googleId: text("google_id"),
  lat: doublePrecision("lat"),
  lng: doublePrecision("lng"),
  address: text("address"),
  mapsUrl: text("maps_url"),
  websiteUrl: text("website_url"),
  rating: doublePrecision("rating"),
  userRatingCount: integer("user_rating_count"),
  photoName: text("photo_name"),
  photoAuthors: jsonb("photo_authors").$type<string[]>(),
  openingHours: jsonb("opening_hours").$type<StoredHours>(),
  currentHours: jsonb("current_hours").$type<StoredHours>(),
  reviews: jsonb("reviews").$type<StoredReview[]>(),
  aiTips: jsonb("ai_tips").$type<string[]>(),
  aiTipsCheckedAt: timestamp("ai_tips_checked_at", { withTimezone: true }),
  businessStatus: text("business_status"),
  googleError: text("google_error"),
  googleCheckedAt: timestamp("google_checked_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const travelRoutesTable = pgTable("travel_routes", {
  cacheKey: text("cache_key").primaryKey(),
  fromId: text("from_id").notNull(),
  toId: text("to_id").notNull(),
  status: text("status").notNull(),
  distanceMeters: integer("distance_meters"),
  durationSeconds: integer("duration_seconds"),
  polyline: text("polyline"),
  error: text("error"),
  checkedAt: timestamp("checked_at", { withTimezone: true }).defaultNow().notNull(),
});

export type StoredSeasonalEvent = {
  title: string;
  area?: string;
  timing?: string;
  tip: string;
  sourceUrl?: string;
};

export const travelSeasonalCacheTable = pgTable("travel_seasonal_cache", {
  cacheKey: text("cache_key").primaryKey(),
  yearMonth: text("year_month").notNull(),
  regions: jsonb("regions").$type<string[]>().notNull(),
  seasonSummary: text("season_summary").notNull(),
  events: jsonb("events").$type<StoredSeasonalEvent[]>().notNull().default([]),
  checkedAt: timestamp("checked_at", { withTimezone: true }).defaultNow().notNull(),
});

export const travelOfficialCacheTable = pgTable("travel_official_cache", {
  cacheKey: text("cache_key").primaryKey(),
  placeId: text("place_id").notNull(),
  requestedDates: jsonb("requested_dates").$type<string[]>().notNull(),
  result: jsonb("result").$type<Record<string, unknown>>().notNull(),
  checkedAt: timestamp("checked_at", { withTimezone: true }).defaultNow().notNull(),
});

export const travelPlanHistoryTable = pgTable("travel_plan_history", {
  inputHash: text("input_hash").primaryKey(),
  input: jsonb("input").$type<Record<string, unknown>>().notNull(),
  plan: jsonb("plan").$type<Record<string, unknown>>().notNull(),
  aiGenerated: boolean("ai_generated").notNull().default(false),
  checkedAt: timestamp("checked_at", { withTimezone: true }).defaultNow().notNull(),
});

export type StoredRegionBounds = {
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
};

export type StoredAreaRule = {
  area: string;
  pattern: string;
};

export const travelRegionsTable = pgTable("travel_regions", {
  id: text("id").primaryKey(),
  name: text("name").notNull().unique(),
  country: text("country").notNull().default("일본"),
  centerLat: doublePrecision("center_lat").notNull(),
  centerLng: doublePrecision("center_lng").notNull(),
  searchRadius: integer("search_radius").notNull().default(25000),
  bounds: jsonb("bounds").$type<StoredRegionBounds>().notNull(),
  addressPattern: text("address_pattern"),
  areaRules: jsonb("area_rules").$type<StoredAreaRule[]>().notNull().default([]),
  seasonalFocus: jsonb("seasonal_focus").$type<string[]>().notNull().default([]),
  sortOrder: integer("sort_order").notNull().default(100),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export type TravelRegionRow = typeof travelRegionsTable.$inferSelect;
export type NewTravelRegionRow = typeof travelRegionsTable.$inferInsert;
export type TravelPlaceRow = typeof travelPlacesTable.$inferSelect;
export type NewTravelPlaceRow = typeof travelPlacesTable.$inferInsert;
export type TravelRouteRow = typeof travelRoutesTable.$inferSelect;
export type NewTravelRouteRow = typeof travelRoutesTable.$inferInsert;
export type TravelSeasonalCacheRow = typeof travelSeasonalCacheTable.$inferSelect;
export type TravelOfficialCacheRow = typeof travelOfficialCacheTable.$inferSelect;
export type TravelPlanHistoryRow = typeof travelPlanHistoryTable.$inferSelect;
