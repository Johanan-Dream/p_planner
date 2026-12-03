import type {
  TravelCatalog,
  TravelPlace,
  TravelLeg,
  TravelService,
  TravelPlaceSearchResponse,
  TravelPlaceSearchResult,
  TravelDay,
} from "@workspace/api-zod";
import type { TravelPlaceRow, StoredHours, StoredReview } from "@workspace/db";
import { REGION_BIAS } from "./catalog";
import { hydrateOfficialCache } from "./official";
import {
  listStoredPlaces,
  getStoredPlace,
  getStoredPlacesByIds,
  savePlaceEnrichment,
  rowToTravelPlace,
  getCachedRoute,
  saveCachedRoute,
  dbHealthSummary,
  findStoredPlaceByGoogleId,
} from "./store";

const PROBE_TTL = 15 * 60_000;
const PLACE_TTL_OK = 7 * 24 * 3_600_000;
const PLACE_TTL_ERR = 10 * 60_000;

const services = new Map<string, TravelService>();
const photoNames = new Map<string, string>();
const routeMemCache = new Map<string, { expires: number; leg: TravelLeg }>();
const placePending = new Map<string, Promise<TravelPlaceRow | undefined>>();
let probesAt = 0;
let bgEnrichRunning = false;

function status(name: string, state: string, message: string) {
  services.set(name, { name, status: state, message });
}

export function serviceSnapshot(): TravelService[] {
  return ["PostgreSQL", "Google Places", "Google Routes", "Google 지도", "OpenAI"].map(
    name =>
      services.get(name) ?? {
        name,
        status: "unchecked",
        message:
          name === "OpenAI"
            ? "실제 AI 요청은 버튼을 누를 때만 실행합니다."
            : "아직 실제 요청을 확인하지 않았어요.",
      },
  );
}

function safeError(service: string, error: unknown): string {
  const key = process.env.GOOGLE_MAP_KEY;
  const aiKey = process.env.OPENAI_API_KEY;
  let message = error instanceof Error ? error.message : "NETWORK_ERROR";
  if (key) message = message.replaceAll(key, "[비공개]");
  if (aiKey) message = message.replaceAll(aiKey, "[비공개]");
  return `${service} 미연동/오류: ${message.slice(0, 350)}. API 활성화·결제·키의 서버 요청 권한을 확인해 주세요.`;
}

function isInKansai(lat?: number, lng?: number): boolean {
  return (
    lat !== undefined &&
    lng !== undefined &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= 34.1 &&
    lat <= 35.4 &&
    lng >= 134.8 &&
    lng <= 136.3
  );
}

function haversineMeters(a: { lat?: number; lng?: number }, b: { lat?: number; lng?: number }): number {
  if (a.lat == null || a.lng == null || b.lat == null || b.lng == null) return Infinity;
  const r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r;
  const dLng = (b.lng - a.lng) * r;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(h));
}

function inferRegion(address?: string, lat?: number, lng?: number, fallback = "오사카"): string {
  const a = address ?? "";
  if (/교토|京都|Kyoto/i.test(a)) return "교토";
  if (/나라|奈良|Nara/i.test(a)) return "나라";
  if (/고베|효고|神戸|兵庫|Kobe|Hyogo/i.test(a)) return "고베";
  if (/오사카|大阪|Osaka/i.test(a)) return "오사카";
  if (lat != null && lng != null) {
    const regions = ["오사카", "교토", "나라", "고베"] as const;
    let best = fallback;
    let bestDist = Infinity;
    for (const r of regions) {
      const bias = REGION_BIAS[r];
      const d = haversineMeters({ lat, lng }, bias);
      if (d < bestDist) {
        bestDist = d;
        best = r;
      }
    }
    return best;
  }
  return fallback === "전체" ? "오사카" : fallback;
}

function inferArea(address?: string, region = "오사카"): string {
  const a = address ?? "";
  const checks: [RegExp, string][] = [
    [/도톤보리|난바|道頓堀|難波|Namba|Dotonbori/i, "난바"],
    [/신사이바시|호리에|아메리카무라|心斎橋|堀江|Shinsaibashi/i, "신사이바시"],
    [/우메다|키타구|기타구|梅田|北区|Umeda|나카노시마|中之島/i, "우메다"],
    [/나카자키|中崎|텐진바시|天神橋/i, "나카자키초"],
    [/오사카성|大阪城|주오구|中央区|쓰루하시|鶴橋/i, "오사카성"],
    [/텐노지|신세카이|아베노|天王寺|新世界|阿倍野|나니와|浪速/i, "텐노지·신세카이"],
    [/유니버설|고노하나|미나토구|此花|港区|덴포잔|天保山/i, "베이 에어리어"],
    [/히가시야마|東山|기요미즈|清水/i, "교토 히가시야마"],
    [/기온|祇園/i, "교토 기온"],
    [/아라시야마|嵐山|우쿄구|右京区/i, "교토 아라시야마"],
    [/후시미|伏見/i, "교토 남부"],
    [/산노미야|三宮|추오구|中央区/i, "고베 산노미야"],
    [/기타노|北野/i, "고베 기타노"],
    [/아리마|有馬/i, "고베 아리마"],
    [/나라마치|ならまち/i, "나라마치"],
  ];
  for (const [re, label] of checks) {
    if (re.test(a)) return label;
  }
  return region;
}

function inferCategory(types: string[] = [], primaryType = "", name = ""): string {
  const all = [primaryType, ...types].map(t => t.toLowerCase());
  const has = (list: string[]) => list.some(x => all.some(t => t.includes(x)));
  if (has(["cafe", "coffee", "bakery", "dessert", "ice_cream", "tea_house", "confectionery"]) || /카페|커피|베이커리|디저트|치즈케이크/i.test(name))
    return "카페";
  if (has(["restaurant", "ramen", "sushi", "izakaya", "steak", "barbecue", "meal", "food", "bar", "pub"]) || /라멘|스시|초밥|오코노미|야키니쿠|쿠시카츠|식당|규카츠|이자카야/i.test(name))
    return "맛집";
  if (has(["spa", "hot_spring", "sauna", "bathhouse"]) || /온천|스파|onsen/i.test(name))
    return "온천·휴식";
  if (has(["amusement_park", "aquarium", "zoo", "museum", "art_gallery", "theme_park", "bowling"]) || /박물관|미술관|수족관|유니버설|팀랩|체험/i.test(name))
    return "테마파크·체험";
  if (has(["observation_deck", "ferris_wheel", "tower"]) || /전망대|관람차|타워|스카이/i.test(name))
    return "야경·전망";
  if (has(["market"]) || /시장|상점가|마켓/i.test(name))
    return "시장";
  if (has(["shopping_mall", "department_store", "store", "clothing", "book_store", "electronics", "gift_shop"]) || /백화점|파르코|쇼핑|돈키호테|편집숍|아울렛/i.test(name))
    return "쇼핑";
  if (has(["pedestrian", "plaza", "square"]) || /거리|골목|요코초|스트리트/i.test(name))
    return "거리";
  return "명소";
}

async function googleJson(url: string, body: object, fields: string): Promise<any> {
  if (!process.env.GOOGLE_MAP_KEY) throw new Error("키 없음");
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": process.env.GOOGLE_MAP_KEY,
      "X-Goog-FieldMask": fields,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const data = (await response.json()) as {
    error?: { status?: string; details?: { reason?: string }[] };
  };
  if (!response.ok) {
    const reason = data.error?.details?.find(x => x.reason)?.reason;
    throw new Error(`HTTP ${response.status} ${data.error?.status ?? ""} ${reason ?? ""}`);
  }
  return data;
}

async function mapProbe() {
  if (!process.env.GOOGLE_MAP_KEY) {
    status("Google 지도", "error", "GOOGLE_MAP_KEY 없음 · 지도 미연동");
    return;
  }
  try {
    const u = new URL("https://maps.googleapis.com/maps/api/staticmap");
    u.search = new URLSearchParams({
      center: "34.68,135.50",
      zoom: "11",
      size: "160x100",
      key: process.env.GOOGLE_MAP_KEY,
    }).toString();
    const r = await fetch(u, { signal: AbortSignal.timeout(15000) });
    if (!r.ok || !r.headers.get("content-type")?.startsWith("image/"))
      throw new Error(`HTTP ${r.status}`);
    await r.arrayBuffer();
    status(
      "Google 지도",
      "connected",
      "Google 지도 이미지 응답 확인 · 서버 프록시 사용, 키는 화면에 전달하지 않음",
    );
  } catch (e) {
    status("Google 지도", "error", safeError("Google 지도", e));
  }
}

async function aiProbe() {
  if (!process.env.OPENAI_API_KEY) {
    status("OpenAI", "error", "OPENAI_API_KEY 없음 · AI 미연동, 직접 입력은 사용 가능");
    return;
  }
  try {
    const r = await fetch("https://api.openai.com/v1/models", {
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    await r.arrayBuffer();
    status(
      "OpenAI",
      "available",
      "인증·모델 조회 확인. AI 요청 반영·공식 정보 확인 버튼에서만 AI를 호출하며, 일정 배치는 규칙 기반입니다.",
    );
  } catch (e) {
    status("OpenAI", "error", safeError("OpenAI", e));
  }
}

async function mapLimit<T, R>(
  items: T[],
  fn: (item: T) => Promise<R>,
  limit = 4,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await fn(items[index]);
      }
    }),
  );
  return results;
}

function isRowFresh(row: TravelPlaceRow): boolean {
  if (!row.googleCheckedAt) return false;
  const age = Date.now() - row.googleCheckedAt.getTime();
  return row.googleId ? age < PLACE_TTL_OK : age < PLACE_TTL_ERR;
}

const PLACE_FIELD_MASK =
  "places.id,places.displayName,places.location,places.formattedAddress,places.googleMapsUri,places.websiteUri,places.regularOpeningHours,places.currentOpeningHours,places.rating,places.userRatingCount,places.photos,places.reviews,places.businessStatus,places.types,places.primaryType";

function parseReviews(raw: unknown): StoredReview[] | null {
  if (!Array.isArray(raw)) return null;
  const list: StoredReview[] = [];
  for (const item of raw.slice(0, 5)) {
    const text = String((item as any)?.text?.text ?? (item as any)?.originalText?.text ?? "").trim();
    if (!text) continue;
    list.push({
      text: text.slice(0, 320),
      ...(typeof (item as any)?.rating === "number" ? { rating: (item as any).rating } : {}),
      ...(typeof (item as any)?.relativePublishTimeDescription === "string"
        ? { publishTime: (item as any).relativePublishTimeDescription }
        : {}),
      ...(typeof (item as any)?.authorAttribution?.displayName === "string"
        ? { author: (item as any).authorAttribution.displayName }
        : {}),
    });
  }
  return list.length ? list : null;
}

export async function enrichRow(
  row: TravelPlaceRow,
  force = false,
): Promise<TravelPlaceRow> {
  if (!force && isRowFresh(row)) {
    if (row.photoName) photoNames.set(row.id, row.photoName);
    return row;
  }
  const existing = placePending.get(row.id);
  if (existing) return (await existing) ?? row;

  const job = (async () => {
    const checkedAt = new Date();
    const bias = REGION_BIAS[row.region] ?? REGION_BIAS["오사카"];
    try {
      const d = await googleJson(
        "https://places.googleapis.com/v1/places:searchText",
        {
          textQuery: row.searchQuery,
          languageCode: "ko",
          pageSize: 1,
          locationBias: {
            circle: {
              center: { latitude: bias.lat, longitude: bias.lng },
              radius: bias.radius,
            },
          },
        },
        PLACE_FIELD_MASK,
      );
      const p = d.places?.[0];
      if (!p?.id || !p.location || !isInKansai(p.location.latitude, p.location.longitude)) {
        throw new Error("간사이(오사카·교토·나라·고베) 내 일치 장소를 확인하지 못함");
      }
      const photoName = p.photos?.[0]?.name ?? null;
      if (photoName) photoNames.set(row.id, photoName);
      const photoAuthors = photoName
        ? (p.photos[0].authorAttributions ?? [])
            .map((a: any) => a.displayName)
            .filter(Boolean)
        : null;
      return await savePlaceEnrichment(row.id, {
        googleId: p.id,
        lat: p.location.latitude,
        lng: p.location.longitude,
        address: p.formattedAddress ?? null,
        mapsUrl: p.googleMapsUri ?? row.mapsUrl,
        websiteUrl: p.websiteUri ?? null,
        rating: typeof p.rating === "number" ? p.rating : null,
        userRatingCount: typeof p.userRatingCount === "number" ? p.userRatingCount : null,
        photoName,
        photoAuthors,
        openingHours: (p.regularOpeningHours as StoredHours | undefined) ?? null,
        currentHours: (p.currentOpeningHours as StoredHours | undefined) ?? null,
        reviews: parseReviews(p.reviews),
        businessStatus: p.businessStatus ?? null,
        googleError: null,
        googleCheckedAt: checkedAt,
      });
    } catch (e) {
      return await savePlaceEnrichment(row.id, {
        googleError: safeError("Google Places", e),
        googleCheckedAt: checkedAt,
      });
    }
  })();

  placePending.set(row.id, job);
  try {
    return (await job) ?? row;
  } finally {
    placePending.delete(row.id);
  }
}

export async function enrichAllPlaces(force = false): Promise<{ total: number; ok: number; failed: number }> {
  const rows = await listStoredPlaces();
  const targets = force ? rows : rows.filter(r => !isRowFresh(r));
  if (targets.length) {
    await mapLimit(targets, row => enrichRow(row, force), 5);
  }
  const latest = await listStoredPlaces();
  const ok = latest.filter(r => Boolean(r.googleId)).length;
  return { total: latest.length, ok, failed: latest.length - ok };
}

function triggerBackgroundEnrichment(rows: TravelPlaceRow[]) {
  if (process.env.VERCEL || bgEnrichRunning || !process.env.GOOGLE_MAP_KEY) return;
  const stale = rows.filter(r => !isRowFresh(r));
  if (!stale.length) return;
  bgEnrichRunning = true;
  void mapLimit(stale.slice(0, 20), row => enrichRow(row, false), 4)
    .catch(() => {})
    .finally(() => {
      bgEnrichRunning = false;
    });
}

export async function getCatalog(): Promise<TravelCatalog> {
  const checkedAt = new Date().toISOString();
  await hydrateOfficialCache();
  const probes =
    Date.now() - probesAt > PROBE_TTL
      ? ((probesAt = Date.now()), Promise.all([mapProbe(), aiProbe()]))
      : Promise.resolve();

  let rows = await listStoredPlaces();
  if (process.env.VERCEL && process.env.GOOGLE_MAP_KEY) {
    // On Serverless, await a bounded batch before responding so in-flight fetches are never frozen.
    const stale = rows.filter(r => !isRowFresh(r));
    if (stale.length) {
      await mapLimit(stale.slice(0, 12), row => enrichRow(row, false), 6).catch(() => {});
      rows = await listStoredPlaces();
    }
  } else {
    triggerBackgroundEnrichment(rows);
  }
  for (const r of rows) {
    if (r.photoName) photoNames.set(r.id, r.photoName);
  }

  await probes;
  const dbInfo = await dbHealthSummary();
  status(
    "PostgreSQL",
    dbInfo.ok ? "connected" : "disabled",
    dbInfo.ok
      ? `PostgreSQL 연결됨 · 총 ${dbInfo.count}곳 저장 (Google 보강 ${dbInfo.enriched}곳 · 직접 추가 ${dbInfo.custom}곳)`
      : "DATABASE_URL 미설정 · 메모리 모드로 동작 중",
  );

  const enrichedCount = rows.filter(r => Boolean(r.googleId)).length;
  status(
    "Google Places",
    !process.env.GOOGLE_MAP_KEY
      ? "error"
      : enrichedCount === rows.length
        ? "connected"
        : enrichedCount > 0
          ? "connected"
          : "unchecked",
    !process.env.GOOGLE_MAP_KEY
      ? "GOOGLE_MAP_KEY 없음 · 기본 목록만 표시"
      : `${enrichedCount}/${rows.length}곳 Google 정보 캐시 완료. 운영시간은 Google 제공 정보이며 여행일 임시 휴무는 별도 확인 필요.`,
  );

  return {
    places: rows.map(rowToTravelPlace),
    checkedAt,
    services: serviceSnapshot(),
  };
}

export async function getPlaceDetail(id: string): Promise<TravelPlace | null> {
  const row = await getStoredPlace(id);
  if (!row) return null;
  const updated = process.env.GOOGLE_MAP_KEY ? await enrichRow(row, false) : row;
  return rowToTravelPlace(updated);
}

export async function enrichSelectedPlaces(ids: string[]): Promise<TravelPlace[]> {
  const rows = await getStoredPlacesByIds(ids);
  if (process.env.GOOGLE_MAP_KEY) {
    const stale = rows.filter(r => !isRowFresh(r));
    if (stale.length) {
      await mapLimit(stale, r => enrichRow(r, false), 4);
    }
  }
  const all = await listStoredPlaces();
  return all.map(rowToTravelPlace);
}

export async function searchGooglePlaces(
  query: string,
  region = "전체",
): Promise<TravelPlaceSearchResponse> {
  const trimmed = query.trim();
  const normalizedRegion = region in REGION_BIAS ? region : "전체";
  const bias = REGION_BIAS[normalizedRegion];
  const textQuery =
    normalizedRegion !== "전체" && !trimmed.includes(normalizedRegion)
      ? `${trimmed} ${normalizedRegion}`
      : trimmed;

  const d = await googleJson(
    "https://places.googleapis.com/v1/places:searchText",
    {
      textQuery,
      languageCode: "ko",
      pageSize: 8,
      locationBias: {
        circle: {
          center: { latitude: bias.lat, longitude: bias.lng },
          radius: bias.radius,
        },
      },
    },
    PLACE_FIELD_MASK,
  );

  const rawPlaces: any[] = Array.isArray(d.places) ? d.places : [];
  const results: TravelPlaceSearchResult[] = [];
  for (const p of rawPlaces) {
    if (!p?.id || !p.displayName?.text) continue;
    const lat = p.location?.latitude;
    const lng = p.location?.longitude;
    if (!isInKansai(lat, lng)) continue;

    const existing = await findStoredPlaceByGoogleId(p.id);
    const inferredRegion = inferRegion(p.formattedAddress, lat, lng, normalizedRegion);
    const inferredArea = inferArea(p.formattedAddress, inferredRegion);
    const inferredCategory = inferCategory(p.types, p.primaryType, p.displayName.text);
    const photoName = p.photos?.[0]?.name;
    const photoAuthors = photoName
      ? (p.photos[0].authorAttributions ?? [])
          .map((a: any) => a.displayName)
          .filter(Boolean)
      : undefined;

    results.push({
      googleId: p.id,
      name: p.displayName.text,
      address: p.formattedAddress,
      region: inferredRegion,
      area: inferredArea,
      category: inferredCategory,
      description: p.formattedAddress
        ? `${inferredArea} · ${p.formattedAddress}`
        : `${inferredRegion} ${inferredArea} · Google 검색 결과`,
      ...(lat != null ? { lat } : {}),
      ...(lng != null ? { lng } : {}),
      ...(typeof p.rating === "number" ? { rating: p.rating } : {}),
      ...(typeof p.userRatingCount === "number" ? { userRatingCount: p.userRatingCount } : {}),
      ...(p.googleMapsUri ? { mapsUrl: p.googleMapsUri } : {}),
      ...(p.websiteUri ? { websiteUrl: p.websiteUri } : {}),
      ...(p.businessStatus ? { businessStatus: p.businessStatus } : {}),
      ...(p.regularOpeningHours ? { openingHours: p.regularOpeningHours } : {}),
      ...(p.currentOpeningHours ? { currentHours: p.currentOpeningHours } : {}),
      ...(photoName ? { photoName } : {}),
      ...(photoAuthors?.length ? { photoAuthors } : {}),
      ...(existing ? { existingPlaceId: existing.id } : {}),
    });
  }

  return { query: trimmed, region: normalizedRegion, results };
}

export async function getLeg(from: TravelPlace, to: TravelPlace): Promise<TravelLeg> {
  const cacheKey = `${from.id}:${to.id}`;
  const mem = routeMemCache.get(cacheKey);
  if (mem && mem.expires > Date.now()) return mem.leg;

  const dbCached = await getCachedRoute(cacheKey);
  if (dbCached) {
    routeMemCache.set(cacheKey, {
      expires: Date.now() + (dbCached.status === "connected" ? 30 * 60_000 : 60_000),
      leg: dbCached,
    });
    return dbCached;
  }

  let leg: TravelLeg;
  try {
    if (
      from.lat === undefined ||
      to.lat === undefined ||
      from.lng === undefined ||
      to.lng === undefined
    ) {
      throw new Error("장소 좌표 확인 필요");
    }
    const d = await googleJson(
      "https://routes.googleapis.com/directions/v2:computeRoutes",
      {
        origin: { location: { latLng: { latitude: from.lat, longitude: from.lng } } },
        destination: { location: { latLng: { latitude: to.lat, longitude: to.lng } } },
        travelMode: "WALK",
        languageCode: "ko",
        units: "METRIC",
      },
      "routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline",
    );
    const r = d.routes?.[0];
    const seconds = Number(String(r?.duration ?? "").replace(/s$/, ""));
    if (
      !r ||
      !Number.isFinite(r.distanceMeters) ||
      !Number.isFinite(seconds) ||
      !r.polyline?.encodedPolyline
    ) {
      throw new Error("실제 도보 경로 없음");
    }
    leg = {
      fromId: from.id,
      toId: to.id,
      status: "connected",
      distanceMeters: r.distanceMeters,
      durationSeconds: seconds,
      polyline: r.polyline.encodedPolyline,
    };
  } catch (e) {
    leg = { fromId: from.id, toId: to.id, status: "error", error: safeError("Google Routes", e) };
  }

  routeMemCache.set(cacheKey, {
    expires: Date.now() + (leg.status === "connected" ? 30 * 60_000 : 60_000),
    leg,
  });
  await saveCachedRoute(leg).catch(() => {});
  return leg;
}

export async function getRouteMatrix(places: TravelPlace[]): Promise<Record<string, TravelLeg>> {
  const pairSet = new Map<string, { from: TravelPlace; to: TravelPlace }>();
  if (places.length <= 8) {
    for (const from of places) {
      for (const to of places) {
        if (from.id !== to.id) pairSet.set(`${from.id}:${to.id}`, { from, to });
      }
    }
  } else {
    // For larger selections, query K nearest neighbors + same-area/same-region peers to stay fast & bounded.
    for (const from of places) {
      const others = places
        .filter(to => to.id !== from.id)
        .sort((a, b) => haversineMeters(from, a) - haversineMeters(from, b));
      const nearest = others.slice(0, 5);
      const sameArea = others.filter(to => to.area === from.area);
      for (const to of [...nearest, ...sameArea]) {
        pairSet.set(`${from.id}:${to.id}`, { from, to });
        pairSet.set(`${to.id}:${from.id}`, { from: to, to: from });
      }
    }
  }

  const pairs = [...pairSet.values()];
  const legs = await mapLimit(pairs, ({ from, to }) => getLeg(from, to), 6);
  const count = legs.filter(l => l.status === "connected").length;
  status(
    "Google Routes",
    !legs.length ? "unchecked" : count === legs.length ? "connected" : count ? "partial" : "error",
    !legs.length
      ? "두 장소 이상 배치할 때 실제 도보 경로를 계산해요."
      : `${count}/${legs.length}방향 도보 경로 확인 (PostgreSQL 캐시 활용). ${
          count < legs.length
            ? legs.find(l => l.error)?.error
            : "거리·시간은 Google 예측값이며 실시간 교통·현장 통행은 보장하지 않아요."
        }`,
  );
  return Object.fromEntries(legs.map(leg => [`${leg.fromId}:${leg.toId}`, leg]));
}

export async function ensureDayRouteLegs(
  days: TravelDay[],
  matrix: Record<string, TravelLeg>,
): Promise<boolean> {
  const missing: { from: TravelPlace; to: TravelPlace }[] = [];
  const seen = new Set<string>();
  for (const day of days) {
    for (let i = 1; i < day.visits.length; i++) {
      const from = day.visits[i - 1].place;
      const to = day.visits[i].place;
      const key = `${from.id}:${to.id}`;
      if (!matrix[key] && !seen.has(key)) {
        seen.add(key);
        missing.push({ from, to });
      }
    }
  }
  if (!missing.length) return false;
  const fetched = await mapLimit(missing, ({ from, to }) => getLeg(from, to), 4);
  for (const leg of fetched) {
    matrix[`${leg.fromId}:${leg.toId}`] = leg;
  }
  return true;
}

export function mapViewport(
  places: TravelPlace[],
): { lat: number; lng: number; zoom: number } | undefined {
  const points = places.filter(p => p.lat !== undefined && p.lng !== undefined);
  if (!points.length) return undefined;
  const lat =
    (Math.min(...points.map(p => p.lat!)) + Math.max(...points.map(p => p.lat!))) / 2;
  const lng =
    (Math.min(...points.map(p => p.lng!)) + Math.max(...points.map(p => p.lng!))) / 2;
  let zoom = 15;
  const project = (latitude: number) => {
    const s = Math.sin((latitude * Math.PI) / 180);
    return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * 256;
  };
  while (zoom > 7) {
    const scale = 2 ** zoom;
    const w =
      ((Math.max(...points.map(p => p.lng!)) - Math.min(...points.map(p => p.lng!))) / 360) *
      256 *
      scale;
    const ys = points.map(p => project(p.lat!));
    const h = (Math.max(...ys) - Math.min(...ys)) * scale;
    if (w < 520 && h < 240) break;
    zoom--;
  }
  return { lat, lng, zoom };
}

export async function fetchMap(ids: string[]): Promise<{ content: Buffer; contentType: string }> {
  const rows = await getStoredPlacesByIds(ids);
  const byId = new Map(rows.map(r => [r.id, rowToTravelPlace(r)]));
  const selected = ids.map(id => byId.get(id)).filter((p): p is TravelPlace => !!p);
  const view = mapViewport(selected);
  if (!view || !process.env.GOOGLE_MAP_KEY) throw new Error("좌표 또는 지도 키 확인 필요");
  const u = new URL("https://maps.googleapis.com/maps/api/staticmap");
  u.search = new URLSearchParams({
    center: `${view.lat},${view.lng}`,
    zoom: String(view.zoom),
    size: "640x360",
    scale: "1",
    maptype: "roadmap",
    language: "ko",
    key: process.env.GOOGLE_MAP_KEY,
  }).toString();
  for (let i = 1; i < selected.length; i++) {
    const leg = await getLeg(selected[i - 1], selected[i]);
    if (leg.status === "connected" && leg.polyline) {
      u.searchParams.append("path", `color:0x2563ebff|weight:4|enc:${leg.polyline}`);
    }
  }
  const r = await fetch(u, { signal: AbortSignal.timeout(15000) });
  if (!r.ok || !r.headers.get("content-type")?.startsWith("image/")) {
    status(
      "Google 지도",
      "error",
      `지도 미연동 · HTTP ${r.status}. Maps Static API 권한 확인 필요`,
    );
    throw new Error("Google 지도 이미지 요청 실패");
  }
  return {
    content: Buffer.from(await r.arrayBuffer()),
    contentType: r.headers.get("content-type") ?? "image/png",
  };
}

export async function fetchPhoto(
  id: string,
): Promise<{ content: Buffer; contentType: string } | null> {
  let name = photoNames.get(id);
  if (!name) {
    const row = await getStoredPlace(id);
    if (row?.photoName) {
      name = row.photoName;
      photoNames.set(id, name);
    }
  }
  if (!name || !/^places\/[^/]+\/photos\/[^/]+$/.test(name) || !process.env.GOOGLE_MAP_KEY)
    return null;
  const u = new URL(`https://places.googleapis.com/v1/${name}/media`);
  u.searchParams.set("maxWidthPx", "640");
  const r = await fetch(u, {
    headers: { "X-Goog-Api-Key": process.env.GOOGLE_MAP_KEY },
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok || !r.headers.get("content-type")?.startsWith("image/")) return null;
  return {
    content: Buffer.from(await r.arrayBuffer()),
    contentType: r.headers.get("content-type") ?? "image/jpeg",
  };
}

export function setAiResult(ok: boolean, message: string) {
  status("OpenAI", ok ? "connected" : "error", message);
}
