# 피플랜(P Plan) 지역 확장 가이드

피플랜은 **DB 기반 멀티 지역 구조(`travel_regions` + `travel_places`)** 로 동작합니다.  
도쿄, 후쿠오카, 삿포로, 제주 등 새로운 여행 지역을 추가할 때 **코드 수정이나 재배포 없이 PostgreSQL(Neon)에 데이터만 추가**하면 프론트엔드 지역 탭, Google Places 검색 범위, 구역(`area`) 자동 분류, AI 일정·계절 프롬프트가 모두 자동으로 확장됩니다.

---

## 1. 확장 동작 원리

| 레이어 | 동작 방식 | 소스 위치 |
| --- | --- | --- |
| 지역 메타데이터 | `travel_regions` 테이블에서 `is_active = true` 행을 `sort_order` 순으로 조회 (60초 캐시) | `lib/db/src/schema/places.ts`, `store.ts` |
| 초기 시드 정책 | `travel_regions` / `travel_places`는 **테이블이 비어 있을 때만** `catalog.ts`의 초기 시드를 1회 적재하므로 운영 중 DB 변경 내용이 재배포 시 덮어써지지 않음 | `store.ts` (`ensureInitialRegions`, `ensureCuratedSeeds`) |
| Google Places 검색·보강 | 활성 지역의 `center_lat/lng`, `search_radius`, `bounds`, `address_pattern`, `area_rules`를 DB에서 읽어 검색 바이어스·유효성 검증·구역 추론 수행 | `google.ts` (`computeRegionBias`, `isInActiveRegions`, `inferRegion`, `inferArea`) |
| AI 프롬프트 | 선택·활성 지역명과 `seasonal_focus`를 계절 웹 검색·일정 생성·대화형 수정 프롬프트에 동적 주입 | `ai-planner.ts`, `routes/travel.ts` |
| 프론트엔드 UI | `/api/travel/catalog` 응답의 `regions` 배열을 기반으로 2단계 지역 필터 탭과 검색 안내 문구를 동적 렌더링 | `artifacts/osaka-ilttan/src/pages/planner.tsx` |

---

## 2. `travel_regions` 컬럼 명세

| 컬럼 | 타입 | 필수 | 설명 |
| --- | --- | --- | --- |
| `id` | `text` (PK) | O | 영문 소문자 슬러그 (예: `tokyo`, `fukuoka`, `jeju`) |
| `name` | `text` (UNIQUE) | O | UI 탭 및 `travel_places.region`과 매칭되는 한국어 지역명 (예: `도쿄`) |
| `country` | `text` | O | 국가명 (예: `일본`, `대한민국`) |
| `center_lat` / `center_lng` | `double precision` | O | Google Places 검색 중심 좌표 |
| `search_radius` | `integer` | O | 검색 바이어스 반경(m). Google Places 제한상 최대 `50000` (보통 `15000`~`35000`) |
| `bounds` | `jsonb` | O | 허용 위경도 경계 박스 `{"minLat", "maxLat", "minLng", "maxLng"}` - 이 범위를 벗어난 Google 검색 결과는 필터링됨 |
| `address_pattern` | `text` | 권장 | Google 주소(`formattedAddress`)에서 지역을 판별하는 대소문자 무시 정규식 (예: `도쿄|東京|Tokyo`) |
| `area_rules` | `jsonb` | 권장 | 세부 권역 자동 분류 규칙 배열 `[{"area": "시부야", "pattern": "시부야|渋谷|Shibuya"}, ...]` |
| `seasonal_focus` | `jsonb` | 선택 | AI 계절·팝업 웹 검색에 추가로 넘길 지역 특화 키워드 배열 |
| `sort_order` | `integer` | O | 프론트 지역 탭 정렬 순서 (낮을수록 왼쪽에 표시, 기존 간사이: 10~40) |
| `is_active` | `boolean` | O | `true`일 때만 서비스 노출 (`false`로 바꾸면 삭제 없이 즉시 숨김) |

---

## 3. 실전 예시: 도쿄(`tokyo`) 지역 추가하기

Neon Console의 **SQL Editor** 또는 `psql "$DATABASE_URL"`에서 아래 SQL을 실행하면 즉시 적용됩니다.

### Step 1. `travel_regions`에 지역 1행 추가
```sql
INSERT INTO travel_regions (
  id, name, country,
  center_lat, center_lng, search_radius,
  bounds, address_pattern, area_rules, seasonal_focus,
  sort_order, is_active
) VALUES (
  'tokyo',
  '도쿄',
  '일본',
  35.6812,
  139.7671,
  30000,
  '{"minLat": 35.45, "maxLat": 35.90, "minLng": 139.45, "maxLng": 140.05}'::jsonb,
  '도쿄|東京|Tokyo',
  '[
    {"area": "시부야·하라주쿠", "pattern": "시부야|하라주쿠|오모테산도|渋谷|原宿|表参道|Shibuya|Harajuku"},
    {"area": "신주쿠", "pattern": "신주쿠|가부키초|新宿|Shinjuku"},
    {"area": "아사쿠사·우에노", "pattern": "아사쿠사|우에노|다이토|浅草|上野|台東|Asakusa|Ueno"},
    {"area": "긴자·도쿄역", "pattern": "긴자|마루노우치|니혼바시|銀座|丸の内|Ginza"},
    {"area": "롯폰기·아자부", "pattern": "롯폰기|아자부|도쿄타워|六本木|麻布|Roppongi"},
    {"area": "오다이바", "pattern": "오다이바|도요스|お台場|豊洲|Odaiba"}
  ]'::jsonb,
  '[
    "시부야·하라주쿠·긴자 팝업스토어 및 전시",
    "도쿄 벚꽃·단풍 명소 및 겨울 일루미네이션"
  ]'::jsonb,
  50,
  true
)
ON CONFLICT (id) DO UPDATE SET
  name = EXCLUDED.name,
  center_lat = EXCLUDED.center_lat,
  center_lng = EXCLUDED.center_lng,
  search_radius = EXCLUDED.search_radius,
  bounds = EXCLUDED.bounds,
  address_pattern = EXCLUDED.address_pattern,
  area_rules = EXCLUDED.area_rules,
  seasonal_focus = EXCLUDED.seasonal_focus,
  sort_order = EXCLUDED.sort_order,
  is_active = EXCLUDED.is_active,
  updated_at = now();
```

### Step 2. 대표 랜드마크 5~15곳 스타터 시드 추가 (선택)
스타터 장소를 몇 곳만 넣어 두면 처음 들어온 사용자도 바로 선택할 수 있고, 이후 사용자가 Google Places 실시간 검색으로 고르는 장소는 자동으로 `travel_places`에 누적됩니다.

```sql
INSERT INTO travel_places (
  id, source, region, area, category, name, description, search_query, tags, default_stay_minutes
) VALUES
  ('tokyo-shibuya-sky', 'curated', '도쿄', '시부야·하라주쿠', '야경·전망', '시부야 스카이', '시부야 스크램블 교차로와 도쿄 전경을 360도로 내려다보는 야외 전망대', 'SHIBUYA SKY Tokyo', '["전망대","야경","석양","시부야"]'::jsonb, 90),
  ('tokyo-sensoji', 'curated', '도쿄', '아사쿠사·우에노', '명소', '센소지 (아사쿠사)', '가미나리몬과 나카미세 거리가 이어지는 도쿄 대표 전통 사찰', 'Senso-ji Asakusa Tokyo', '["사찰","전통거리","먹거리","포토스팟"]'::jsonb, 90),
  ('tokyo-meiji-jingu', 'curated', '도쿄', '시부야·하라주쿠', '명소', '메이지 신궁', '하라주쿠 도심 한가운데 울창한 숲길이 펼쳐지는 대표 신사', 'Meiji Jingu Tokyo', '["신사","숲길","산책","하라주쿠"]'::jsonb, 75),
  ('tokyo-tsukiji-outer', 'curated', '도쿄', '긴자·도쿄역', '시장', '츠키지 장외시장', '신선한 카이센동·타마고야키·해산물 길거리 음식이 모인 아침 시장', 'Tsukiji Outer Market Tokyo', '["시장","해산물","초밥","아침식사"]'::jsonb, 90),
  ('tokyo-teamlab-planets', 'curated', '도쿄', '오다이바', '테마파크·체험', '팀랩 플래닛 도쿄', '맨발로 물과 빛 속을 걷는 몰입형 디지털 아트 뮤지엄', 'teamLab Planets TOKYO', '["팀랩","전시","미디어아트","실내"]'::jsonb, 120)
ON CONFLICT (id) DO NOTHING;
```

> **`id` 규칙**: 반드시 영문 소문자·숫자·하이픈(`/^[a-z0-9-]+$/`)만 사용하세요. 지역명 접두사(`tokyo-`, `fukuoka-`, `jeju-`)를 붙이면 기존 장소와 충돌을 방지할 수 있습니다.
> **`category` 권장값**: `명소`, `거리`, `시장`, `쇼핑`, `맛집`, `카페`, `야경·전망`, `테마파크·체험`, `온천·휴식`

### Step 3. Google 상세/사진/리뷰 보강
- **자동 보강 (기본)**: 최대 60초 뒤 웹 화면을 새로고침하면 Vercel `/api/travel/catalog`가 미보강 장소를 12곳씩 자동으로 Google Places에서 조회해 사진·영업시간·한국어 리뷰를 Neon DB에 저장합니다.
- **대량 추가 시 일괄 보강 (선택)**: 20곳 이상 한 번에 넣었다면 로컬 터미널에서 아래 명령 1회 실행으로 전체를 즉시 채울 수 있습니다.
  ```bash
  DATABASE_URL="<Neon Pooled URL>" GOOGLE_MAP_KEY="<Google Key>" \
    pnpm --filter @workspace/api-server run seed-places
  ```

---

## 4. 국내 지역(예: 제주) 추가 시 참고

국내 지역도 동일한 방식으로 추가할 수 있습니다.
- `country`: `'대한민국'`
- `address_pattern`: `'제주|Jeju'`
- `search_query`: 한국어 지명 그대로 작성 (예: `'성산일출봉 제주'`, `'동문재래시장 제주'`)
- `bounds`: 외곽 섬·해변(우도 등)까지 포함하도록 여유 있게 설정 (예: `minLat: 33.10, maxLat: 33.60, minLng: 126.10, maxLng: 127.00`)

---

## 5. 지역 비활성화 및 롤백

특정 지역을 잠시 숨기거나 테스트 지역을 내릴 때는 데이터를 지우지 말고 `is_active`만 `false`로 전환합니다.

```sql
UPDATE travel_regions
SET is_active = false, updated_at = now()
WHERE id = 'tokyo';
```

- 최대 60초 후 프론트 지역 탭과 Google 검색 허용 범위에서 자동으로 제외됩니다.
- 다시 열려면 `is_active = true`로 바꾸기만 하면 기존 `travel_places` 캐시까지 그대로 복원됩니다.

---

## 6. 확장 후 검증 체크리스트

1. **지역 탭 확인**: 웹 2단계 화면에서 새 지역 탭과 장소 카운트가 노출되는지 확인 (최대 60초 캐시 반영 대기)
2. **장소 카드 보강 확인**: 새로 넣은 장소의 사진·평점·운영시간·리뷰가 정상 채워졌는지 확인 (`google_error` 없음)
3. **실시간 검색 확인**: 새 지역 탭을 선택한 상태에서 Google 검색 → 결과에 지역·구역(`area`)이 정상 추론되고 DB 추가가 되는지 확인
4. **AI 일정 생성 확인**: 새 지역 장소 2~3곳 선택 후 일정 생성 → 계절·팝업 브리핑이 새 지역 기준으로 검색되고, 도보 경로·추천 장소가 새 지역 내에서 자연스럽게 배치되는지 확인

---

## 7. 참고 및 주의사항

- **`bounds` 여유 확보**: 공항·외곽 테마파크·근교 명소가 잘리지 않도록 중심 기준 위경도 ±0.2~0.3도 정도 여유 있게 잡으세요.
- **검색 반경 상한**: Google Places `locationBias.circle.radius` 최대값은 `50000`(50km)입니다. 코드에서 자동으로 `1000~50000`으로 클램프합니다.
- **공식 사이트 이중 검증 (`POST /api/travel/official`)**: 이 기능은 보안상 허용된 공식 도메인 allowlist(`artifacts/api-server/src/lib/travel/official-rules.ts`)를 사용합니다. 새 지역의 특정 시설에 공식 사이트 원문 대조 버튼을 붙이고 싶을 때만 `official-rules.ts`에 도메인을 추가하세요. (일반 Google 운영시간·리뷰·AI 일정 생성은 코드 수정 없이 모두 동작합니다.)
- **기본 히어로 이미지/브랜딩**: 상단 히어로 배너와 타이틀 문구(`index.html`, `planner.tsx`)는 현재 오사카 대표 이미지를 사용하고 있습니다. 멀티 지역을 전면으로 내세울 시점에는 프론트 카피/배너만 별도로 일반화하면 됩니다.
