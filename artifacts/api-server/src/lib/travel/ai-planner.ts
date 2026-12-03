import type {
  TravelInput,
  TravelPlace,
  TravelPlan,
  TravelSeasonalEvent,
  TravelPreference,
} from "@workspace/api-zod";
import {
  clock,
  dateStamp,
  generatePlan,
  modeFor,
  openingWindows,
  scheduleDay,
  type Matrix,
} from "./scheduler";
import { ensureDayRouteLegs, getRouteMatrix, setAiResult } from "./google";
import {
  generateJsonWithAi,
  PROVIDER_LABELS,
  searchSeasonalWithAi,
  scrubSecrets,
  type ResolvedAiConfig,
} from "./ai-client";
import {
  computePlanInputHash,
  getCachedPlan,
  getCachedSeasonal,
  getFreshPlaceAiTips,
  listActiveRegions,
  saveCachedPlan,
  saveCachedSeasonal,
  savePlaceAiTips,
} from "./store";

const DAY_MS = 86_400_000;
const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"];

type SeasonalContext = {
  seasonSummary: string;
  events: TravelSeasonalEvent[];
};

function tripDateList(startDate: string, endDate: string): string[] {
  const s = dateStamp(startDate);
  const e = dateStamp(endDate);
  if (s === null || e === null || e < s) return [];
  const count = Math.min(31, Math.round((e - s) / DAY_MS) + 1);
  return Array.from({ length: count }, (_, i) => new Date(s + i * DAY_MS).toISOString().slice(0, 10));
}

function fmtMinutes(m: number): string {
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

function summarizeHoursForDates(place: TravelPlace, dates: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const d of dates) {
    const w = openingWindows(place, d);
    if (!w.known) out[d] = "미확인";
    else if (!w.intervals.length) out[d] = "휴무";
    else out[d] = w.intervals.map(([a, b]) => `${fmtMinutes(a)}-${fmtMinutes(b)}`).join(",");
  }
  return out;
}

export async function fetchSeasonalContext(
  dates: string[],
  regions: string[],
  aiConfig?: ResolvedAiConfig,
): Promise<SeasonalContext> {
  if (!dates.length) return { seasonSummary: "", events: [] };
  const activeRegions = await listActiveRegions();
  const defaultRegion = activeRegions[0]?.name ?? "오사카";
  const uniqueRegions = [...new Set(regions.length ? regions : [defaultRegion])].sort();
  const regionLabel = uniqueRegions.join("·");
  const yearMonth = dates[0].slice(0, 7);
  const key = `${yearMonth}:${uniqueRegions.join(",")}`;
  const cached = await getCachedSeasonal(key);
  if (cached) return { seasonSummary: cached.seasonSummary, events: cached.events };

  const fallback = (): SeasonalContext => {
    const month = Number(dates[0].slice(5, 7));
    const summary =
      month >= 3 && month <= 4
        ? `${month}월 ${regionLabel} 여행은 봄꽃·벚꽃 시즌입니다. 공원과 주요 산책 코스에 개화 시기를 맞춰 방문하면 좋아요.`
        : month >= 10 && month <= 11
          ? `${month}월 ${regionLabel} 여행은 단풍 시즌입니다. 공원·사찰·야간 라이트업 일정을 함께 즐기기 좋아요.`
          : month === 12 || month <= 2
            ? `${month}월 ${regionLabel} 여행은 겨울 일루미네이션·시즌 마켓·온천 시즌입니다. 해가 일찍 지므로 17시 이후 야경과 실내 맛집·카페 동선이 잘 어울려요.`
            : `${month}월 ${regionLabel} 여행은 여름 축제·야간 산책과 실내 전시·백화점 팝업스토어·카페 투어를 섞어 짜기 좋은 시기예요.`;
    return { seasonSummary: summary, events: [] };
  };

  if (!aiConfig?.apiKey) return fallback();

  const regionFocusHints = activeRegions
    .filter(r => uniqueRegions.includes(r.name))
    .flatMap(r => r.seasonalFocus ?? []);
  const focusList = [
    "계절 요소(벚꽃/단풍/일루미네이션/날씨)",
    `${regionLabel} 시즌 이벤트·축제`,
    ...(regionFocusHints.length ? regionFocusHints.slice(0, 3) : [`${regionLabel} 주요 상권 팝업스토어/전시`]),
  ];

  try {
    const parsed = await searchSeasonalWithAi<{
      seasonSummary?: string;
      events?: Array<{
        title?: string;
        area?: string;
        timing?: string;
        tip?: string;
        sourceUrl?: string | null;
      }>;
    }>(aiConfig, {
      instructions:
        `You are a Korean travel researcher specializing in ${regionLabel}. Use web search to find real seasonal highlights, pop-up stores, illuminations, cherry blossoms, autumn foliage, or festivals relevant to the supplied travel dates and regions. Never fabricate dates or events. Return concise Korean JSON.`,
      inputJson: JSON.stringify({
        travelPeriod: `${dates[0]} ~ ${dates[dates.length - 1]}`,
        regions: uniqueRegions,
        focus: focusList,
      }),
    });
    const events: TravelSeasonalEvent[] = (parsed.events ?? [])
      .filter(e => e?.title && e?.tip)
      .slice(0, 4)
      .map(e => ({
        title: String(e.title).slice(0, 100),
        ...(e.area ? { area: String(e.area).slice(0, 50) } : {}),
        ...(e.timing ? { timing: String(e.timing).slice(0, 60) } : {}),
        tip: String(e.tip).slice(0, 220),
        ...(typeof e.sourceUrl === "string" && /^https?:\/\//.test(e.sourceUrl)
          ? { sourceUrl: e.sourceUrl }
          : {}),
      }));
    const value: SeasonalContext = {
      seasonSummary:
        typeof parsed.seasonSummary === "string" && parsed.seasonSummary.trim()
          ? parsed.seasonSummary.trim().slice(0, 350)
          : fallback().seasonSummary,
      events,
    };
    await saveCachedSeasonal(key, yearMonth, uniqueRegions, value).catch(() => {});
    return value;
  } catch {
    return fallback();
  }
}

type AiVisitDraft = {
  placeId: string;
  slotLabel?: string;
  startTime?: string;
  stayMinutes?: number;
  reason?: string;
  tips?: string[];
};

type AiDayDraft = {
  date: string;
  title?: string;
  summary?: string;
  seasonalTip?: string;
  visits: AiVisitDraft[];
};

type AiPlanDraft = {
  seasonSummary?: string;
  days: AiDayDraft[];
};

async function requestAiItineraryDraft(
  input: TravelInput,
  places: TravelPlace[],
  dates: string[],
  seasonal: SeasonalContext,
  cachedTips: Map<string, string[]>,
  aiConfig: ResolvedAiConfig,
): Promise<AiPlanDraft> {
  if (!aiConfig.apiKey) throw new Error(`${PROVIDER_LABELS[aiConfig.provider]} API 키 없음`);
  const mode = modeFor(input.spontaneity);
  const excluded = new Set(input.excludedIds ?? []);
  const selectedSet = new Set(input.selectedIds);
  const eligible = places.filter(p => !excluded.has(p.id) || selectedSet.has(p.id));

  // Keep payload rich yet compact: reuse fresh DB aiTips when available, otherwise provide raw Google reviews.
  const catalogPayload = eligible.map(p => {
    const existingTips = cachedTips.get(p.id);
    return {
      id: p.id,
      name: p.name,
      region: p.region ?? "오사카",
      area: p.area,
      category: p.category,
      lat: p.lat != null ? Number(p.lat.toFixed(4)) : undefined,
      lng: p.lng != null ? Number(p.lng.toFixed(4)) : undefined,
      rating: p.rating,
      defaultStayMinutes: p.defaultStayMinutes ?? 60,
      hours: summarizeHoursForDates(p, dates),
      description: p.description,
      ...(existingTips?.length
        ? { cachedTips: existingTips }
        : { reviews: (p.reviews ?? []).slice(0, selectedSet.has(p.id) ? 3 : 2).map(rv => rv.text.slice(0, 160)) }),
    };
  });

  const dateLabels = dates.map(d => {
    const dt = new Date(`${d}T00:00:00Z`);
    return `${d} (${WEEKDAYS[dt.getUTCDay()]})`;
  });

  const targetPerDay =
    input.spontaneity <= 30
      ? "3~4곳 (꼼꼼 플래너: 촘촘하게 채우기)"
      : input.spontaneity <= 70
        ? "2~3곳 (반반 여행자: 핵심 동선 + 여유 자유시간)"
        : "1~2곳 (발길 따라: 가볍게 핵심만 넣고 넉넉한 자유시간)";

  const activeRegions = await listActiveRegions();
  const activeRegionNames = activeRegions.map(r => r.name);
  const selectedRegionNames = [
    ...new Set(
      places
        .filter(p => selectedSet.has(p.id))
        .map(p => p.region ?? activeRegionNames[0] ?? "오사카"),
    ),
  ];
  const regionLabel = (selectedRegionNames.length ? selectedRegionNames : activeRegionNames).join("·") || "여행지";

  const systemPrompt = [
    `당신은 한국인 ${regionLabel} 자유여행 전문 AI 플래너 '피플랜'입니다.`,
    "사용자가 정한 여행 날짜, 무계획력, 선택한 랜드마크, 여행 메모를 바탕으로 실제 DB 장소만 사용해 날짜별 세부 일정을 작성합니다.",
    "반드시 다음 원칙을 지키세요:",
    "1. placeId는 반드시 제공된 catalog 배열의 id 중 하나여야 합니다. 존재하지 않는 ID를 만들지 마세요. 같은 placeId를 여러 날에 중복 배치하지 마세요.",
    "2. selectedIds(특히 requiredIds)는 반드시 일정에 포함하세요. 사용자의 preferences(고정 date, time, stayMinutes, order)가 있으면 그대로 존중하세요.",
    "3. includeRecommendations가 true이면, 무계획력 목표 밀도에 맞춰 선택한 랜드마크 주변의 실제 맛집·시장·카페·야경·거리·명소를 시간대 흐름에 맞게 자연스럽게 추천 배치하세요. includeRecommendations가 false이면 selectedIds에 있는 장소만 배치하세요.",
    `4. 시간대 배치: 오전(09:30~11:30 명소·시장·체험), 점심(11:30~13:30 주변 맛집·시장), 오후(13:30~16:30 랜드마크·쇼핑·스페셜티 카페), 저녁(17:30~19:30 맛집·번화가), 야경(17:00~20:30 전망대·야경 명소). 동선이 꼬이지 않도록 하루 안에서는 같은 권역(${activeRegionNames.join("/") || regionLabel})과 가까운 area 위주로 묶으세요.`,
    "5. 영업시간·휴무 엄수: catalog의 hours에서 해당 날짜가 '휴무'인 장소는 그날 배치하지 마세요. 운영시간 안에 들어가도록 startTime과 stayMinutes를 잡으세요.",
    "6. 계절·팝업·이벤트 반영: seasonalContext의 계절 요소(벚꽃·단풍·일루미네이션·팝업스토어·축제)를 해당 날짜의 seasonalTip과 관련 장소의 tips에 자연스럽게 반영하세요.",
    "7. 리뷰 기반 꿀팁 추출: cachedTips가 이미 있으면 재사용·다듬어 활용하고, 없으면 reviews와 장소 특성(야경 일몰 타이밍, 인기 메뉴, 웨이팅 팁, 포토스팟 등)에서 여행자에게 실질적으로 도움이 되는 구체적 꿀팁을 tips 배열(1~2개)에 작성하세요. 리뷰에 없는 가짜 예약 마감일이나 허위 가격은 지어내지 마세요.",
    "8. 응답은 반드시 JSON 객체 하나만 반환하세요: { seasonSummary?: string, days: [{ date: 'YYYY-MM-DD', title: string, summary: string, seasonalTip?: string, visits: [{ placeId: string, slotLabel: '오전'|'점심'|'오후'|'카페·휴식'|'저녁'|'야경', startTime: 'HH:mm', stayMinutes: number, reason: string, tips: string[] }] }] }",
  ].join("\n");

  const userPayload = JSON.stringify({
    dates: dateLabels,
    spontaneity: input.spontaneity,
    mode: mode.name,
    targetVisitsPerDay: targetPerDay,
    includeRecommendations: Boolean(input.includeRecommendations),
    tripNote: input.tripNote ?? "",
    selectedIds: input.selectedIds,
    requiredIds: input.requiredIds,
    preferences: input.preferences ?? {},
    seasonalContext: seasonal,
    catalog: catalogPayload,
  });

  const raw = await generateJsonWithAi<AiPlanDraft>(aiConfig, {
    system: systemPrompt,
    user: userPayload,
    maxTokens: 3400,
    timeoutMs: aiConfig.effort === "xhigh" ? 80000 : 45000,
  });
  if (!Array.isArray(raw?.days)) throw new Error("AI 일정 응답 형식 오류");
  return raw;
}

export async function generateHybridAiPlan(
  input: TravelInput,
  places: TravelPlace[],
  aiConfig: ResolvedAiConfig,
): Promise<TravelPlan> {
  const inputHash = computePlanInputHash(input, {
    provider: aiConfig.provider,
    model: aiConfig.model,
    effort: aiConfig.effort,
  });
  const cachedPlan = await getCachedPlan(inputHash);
  if (cachedPlan) {
    setAiResult(true, "PostgreSQL에 저장된 최근 AI 세부 일정을 재사용했어요 (24시간 이내 유효).");
    return cachedPlan;
  }

  const dates = tripDateList(input.startDate, input.endDate);
  const selectedPlaces = places.filter(p => input.selectedIds.includes(p.id));
  const selectedRegions = [...new Set(selectedPlaces.map(p => p.region ?? "오사카"))];

  // 100% spontaneity never forces appointments; still fetch seasonal summary if available.
  if (input.spontaneity === 100) {
    const seasonal = await fetchSeasonalContext(dates, selectedRegions, aiConfig);
    const plan = generatePlan(input, places, {});
    return {
      ...plan,
      aiGenerated: false,
      seasonSummary: seasonal.seasonSummary || undefined,
      seasonalEvents: seasonal.events,
    };
  }

  const placeById = new Map(places.map(p => [p.id, p]));
  const excluded = new Set(input.excludedIds ?? []);
  const selectedSet = new Set(input.selectedIds);
  const allowRec = Boolean(input.includeRecommendations);

  const [seasonal, cachedTips] = await Promise.all([
    fetchSeasonalContext(dates, selectedRegions, aiConfig),
    getFreshPlaceAiTips(),
  ]);

  if (aiConfig.apiKey && dates.length <= 10) {
    try {
      const draft = await requestAiItineraryDraft(input, places, dates, seasonal, cachedTips, aiConfig);

      // Build sanitized per-day buckets + AI visit metadata.
      const used = new Set<string>();
      const dayBuckets = new Map<string, TravelPlace[]>(dates.map(d => [d, []]));
      const dayMeta = new Map<string, { title?: string; summary?: string; seasonalTip?: string }>();
      const visitMeta = new Map<string, { slotLabel?: string; reason?: string; tips?: string[]; startTime?: string; stayMinutes?: number }>();

      for (const aiDay of draft.days) {
        if (!dayBuckets.has(aiDay.date)) continue;
        dayMeta.set(aiDay.date, {
          title: typeof aiDay.title === "string" && aiDay.title.trim() ? aiDay.title.trim().slice(0, 60) : undefined,
          summary: typeof aiDay.summary === "string" && aiDay.summary.trim() ? aiDay.summary.trim().slice(0, 260) : undefined,
          seasonalTip: typeof aiDay.seasonalTip === "string" && aiDay.seasonalTip.trim() ? aiDay.seasonalTip.trim().slice(0, 240) : undefined,
        });
        const list = dayBuckets.get(aiDay.date)!;
        for (const v of Array.isArray(aiDay.visits) ? aiDay.visits : []) {
          if (!v || typeof v.placeId !== "string") continue;
          const place = placeById.get(v.placeId);
          if (!place) continue;
          if (used.has(place.id)) continue;
          if (!allowRec && !selectedSet.has(place.id)) continue;
          if (!selectedSet.has(place.id) && excluded.has(place.id)) continue;
          // Respect explicit user pinned date if set.
          const pinnedDate = input.preferences?.[place.id]?.date;
          const targetDate = pinnedDate && dayBuckets.has(pinnedDate) ? pinnedDate : aiDay.date;
          dayBuckets.get(targetDate)!.push(place);
          used.add(place.id);
          visitMeta.set(place.id, {
            slotLabel: typeof v.slotLabel === "string" ? v.slotLabel.trim().slice(0, 24) : undefined,
            reason: typeof v.reason === "string" ? v.reason.trim().slice(0, 220) : undefined,
            tips: Array.isArray(v.tips)
              ? v.tips.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map(t => t.trim().slice(0, 200)).slice(0, 3)
              : undefined,
            startTime: typeof v.startTime === "string" && clock(v.startTime) !== null ? v.startTime : undefined,
            stayMinutes:
              typeof v.stayMinutes === "number" && Number.isFinite(v.stayMinutes)
                ? Math.min(480, Math.max(20, Math.round(v.stayMinutes)))
                : undefined,
          });
        }
      }

      // Ensure no required place was accidentally dropped by AI.
      for (const reqId of input.requiredIds) {
        if (used.has(reqId)) continue;
        const place = placeById.get(reqId);
        if (!place) continue;
        const pinnedDate = input.preferences?.[reqId]?.date;
        const targetDate =
          pinnedDate && dayBuckets.has(pinnedDate)
            ? pinnedDate
            : [...dayBuckets.entries()].sort((a, b) => a[1].length - b[1].length)[0][0];
        dayBuckets.get(targetDate)!.push(place);
        used.add(reqId);
      }

      // Build synthetic preferences preserving AI's chosen order/stayMinutes while keeping user preferences strictly authoritative.
      const mergedPrefs: Record<string, TravelPreference> = { ...(input.preferences ?? {}) };
      for (const [date, list] of dayBuckets.entries()) {
        list.forEach((place, idx) => {
          const userPref = input.preferences?.[place.id] ?? {};
          const ai = visitMeta.get(place.id);
          mergedPrefs[place.id] = {
            ...userPref,
            date: userPref.date ?? date,
            order: userPref.order ?? idx,
            stayMinutes: userPref.stayMinutes ?? ai?.stayMinutes ?? place.defaultStayMinutes ?? 60,
            ...(userPref.time ? { time: userPref.time } : {}),
          };
        });
      }

      const activePlaces = [...used].map(id => placeById.get(id)!).filter(Boolean);
      const matrix: Matrix = await getRouteMatrix(activePlaces);

      const mergedInput: TravelInput = { ...input, preferences: mergedPrefs };
      let days = dates.map(date => {
        const list = dayBuckets.get(date) ?? [];
        return scheduleDay(date, list, mergedInput, matrix);
      });

      const fetchedMissing = await ensureDayRouteLegs(days, matrix);
      if (fetchedMissing) {
        days = dates.map(date => scheduleDay(date, dayBuckets.get(date) ?? [], mergedInput, matrix));
      }

      // Decorate days and visits with AI themes, summaries, seasonal tips, slot labels, reasons, and review tips.
      days = days.map(day => {
        const meta = dayMeta.get(day.date);
        return {
          ...day,
          title: meta?.title || day.title,
          ...(meta?.summary ? { summary: meta.summary } : {}),
          ...(meta?.seasonalTip ? { seasonalTip: meta.seasonalTip } : {}),
          visits: day.visits.map(v => {
            const vm = visitMeta.get(v.place.id);
            return {
              ...v,
              ...(vm?.slotLabel ? { slotLabel: vm.slotLabel } : {}),
              ...(vm?.reason ? { reason: vm.reason } : {}),
              ...(vm?.tips?.length ? { tips: vm.tips } : {}),
            };
          }),
        };
      });

      const unscheduled = selectedPlaces
        .filter(p => !used.has(p.id))
        .map(place => ({
          place,
          required: input.requiredIds.includes(place.id),
          reason: "동선·운영시간 또는 무계획력 여유시간에 맞추기 위해 후보로 남겨두었어요.",
        }));

      const budget =
        (clock(input.activityEnd ?? "21:00") ?? 1260) - (clock(input.activityStart ?? "09:00") ?? 540);
      const freePercent = days.some(d => d.freeMinutes === null)
        ? null
        : Math.round(
            (days.reduce((s, d) => s + (d.freeMinutes ?? 0), 0) / (budget * Math.max(1, dates.length))) *
              100,
          );

      // Persist newly extracted AI tips back into travel_places (with aiTipsCheckedAt) for future reuse.
      const tipsToSave: Array<{ id: string; tips: string[] }> = [];
      for (const [placeId, vm] of visitMeta.entries()) {
        if (vm.tips?.length && !cachedTips.has(placeId)) {
          tipsToSave.push({ id: placeId, tips: vm.tips });
        }
      }
      if (tipsToSave.length) {
        await savePlaceAiTips(tipsToSave).catch(() => {});
      }

      setAiResult(
        true,
        `AI 세부 일정 생성 성공 (${PROVIDER_LABELS[aiConfig.provider]} · ${aiConfig.model} · effort:${aiConfig.effort}) · DB 저장 완료`,
      );

      const finalPlan: TravelPlan = {
        days,
        unscheduled,
        warnings: [],
        mode: modeFor(input.spontaneity).name,
        aiGenerated: true,
        seasonSummary: draft.seasonSummary?.trim() || seasonal.seasonSummary || undefined,
        seasonalEvents: seasonal.events,
        freePercent,
        services: [],
        generatedAt: new Date().toISOString(),
      };
      await saveCachedPlan(inputHash, input, finalPlan).catch(() => {});
      return finalPlan;
    } catch (err) {
      const msg = scrubSecrets(err instanceof Error ? err.message : "AI 생성 실패", [
        aiConfig.apiKey,
      ]).slice(0, 120);
      setAiResult(false, `AI 세부 일정 생성 실패(${msg}) · 규칙 기반 초안으로 대체했어요.`);
    }
  }

  // Graceful fallback: rule-based hybrid planner (still uses real Google Routes + seasonal info).
  let activeIds = [...input.selectedIds];
  if (input.includeRecommendations) {
    const prePlan = generatePlan(input, places, {});
    const plannedIds = prePlan.days.flatMap(d => d.visits.map(v => v.place.id));
    activeIds = [...new Set([...activeIds, ...plannedIds])];
  }
  const activePlaces = places.filter(p => activeIds.includes(p.id));
  const matrix = await getRouteMatrix(activePlaces);
  const result = generatePlan(input, places, matrix);
  const fetchedMissing = await ensureDayRouteLegs(result.days, matrix);
  if (fetchedMissing) {
    result.days = result.days.map(day =>
      scheduleDay(
        day.date,
        day.visits.map(v => v.place),
        input,
        matrix,
      ),
    );
  }
  return {
    ...result,
    aiGenerated: false,
    seasonSummary: seasonal.seasonSummary || undefined,
    seasonalEvents: seasonal.events,
  };
}
