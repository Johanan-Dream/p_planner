# 피플랜(P Plan) 시스템 아키텍처 및 DB 명세서

피플랜의 전체 시스템 구조, pnpm monorepo 구성, Hybrid AI 일정 생성 파이프라인, API 엔드포인트, PostgreSQL 스키마 및 TTL 캐시 전략, Vercel + Neon 배포 구성을 정리한 문서입니다.

---

## 1. 시스템 아키텍처 개요

```mermaid
flowchart LR
  User["사용자 브라우저 (React + Vite SPA)"]
  LS["localStorage (AI Provider / Key / Model / Effort)"]
  CDN["Vercel CDN (dist/public 정적 파일)"]
  API["Express 5 API Server (Vercel Function: api/index.mjs)"]
  DB["PostgreSQL (Neon / Local Postgres)"]
  GAPI["Google Maps Platform (Places / Routes / Static Maps)"]
  AI["AI Providers (OpenAI / Gemini / Anthropic)"]

  User -->|정적 리소스| CDN
  User <-->|설정 읽기/저장| LS
  User -->|/api/* + x-ai-* 헤더| API
  API <-->|Drizzle ORM + pg Pool| DB
  API -->|장소·리뷰·도보경로·지도/사진 프록시| GAPI
  API -->|계절 웹검색 · 일정 생성 · 대화형 수정 · 공식 검증| AI
```

### 핵심 설계 원칙
- **Hybrid AI + 결정론적 검증**: AI가 계절·팝업 이벤트, 시간대 흐름, 리뷰 꿀팁을 반영해 초안을 만들고, 서버가 실제 DB `placeId`, Google Routes 도보 시간, 영업시간·휴무를 결정론적으로 검증합니다.
- **DB 우선 + TTL 재조회**: 외부 API(Google Places, Google Routes, AI 웹 검색, AI 일정 생성) 결과를 모두 PostgreSQL에 저장하고, 저장 시각(`checked_at`) 기준 TTL이 만료된 항목만 다시 조회합니다.
- **Zero-touch DB 초기화 & Graceful Fallback**: 서버 첫 DB 접근 시 6개 테이블 생성(`CREATE TABLE IF NOT EXISTS`)과 초기 지역(4개)·큐레이션 장소(55개) 적재를 자동 수행(테이블이 비어 있을 때만 1회 시딩해 운영 중 DB 변경 보존)하며, `DATABASE_URL`이 없는 환경에서는 메모리 `Map`으로 fallback 합니다.
- **Serverless + Multi-provider 운영**: 서버 `.env` 키가 만료돼도 재배포 없이 브라우저 `설정` 플로트에서 OpenAI / Gemini / Anthropic 키·모델·effort를 교체해 즉시 호출할 수 있습니다.

---

## 2. Monorepo 디렉터리 구조

pnpm workspaces + TypeScript 5.9 + Node.js 24 기반입니다.

```text
.
├── api/
│   └── index.mjs                         # Vercel Serverless Function 진입점 (dist/app.mjs export)
├── vercel.json                           # Vercel 빌드·출력·maxDuration(300s)·rewrite 설정
├── artifacts/
│   ├── osaka-ilttan/                     # React 19 + Vite 7 + Tailwind CSS v4 프론트엔드
│   │   ├── public/favicon.svg            # 브랜드 아이콘
│   │   └── src/
│   │       ├── pages/planner.tsx         # 1~4단계 여행 플래너 메인 화면
│   │       ├── components/
│   │       │   ├── api-key-float.tsx     # 좌측 하단 '설정' 플로트 (기본/고급 탭)
│   │       │   └── place-facts.tsx       # 장소 운영시간·리뷰 모달 및 상세 UI
│   │       └── lib/planner.ts            # 클라이언트 유틸·상태·포맷터
│   └── api-server/                       # Express 5 백엔드 API 서버
│       ├── build.mjs                     # esbuild 번들러 (dist/index.mjs + dist/app.mjs)
│       └── src/
│           ├── app.ts                    # Express 앱 정의 (Vercel/로컬 공용)
│           ├── index.ts                  # 로컬·상시 서버 진입점 (app.listen)
│           ├── routes/travel.ts          # /api/travel/* 라우트 핸들러
│           └── lib/travel/
│               ├── ai-client.ts          # OpenAI / Gemini / Anthropic 통합 클라이언트
│               ├── ai-planner.ts         # 계절 검색 + Hybrid AI 일정 생성 엔진
│               ├── catalog.ts            # 간사이 기본 큐레이션 55개 장소 시드
│               ├── google.ts             # Google Places / Routes / Static Map / Photo 프록시
│               ├── official.ts           # 공식 사이트 운영·예약 정보 이중 검증
│               ├── scheduler.ts          # 결정론적 시간 배치·휴무 검증·휴리스틱 스케줄러
│               ├── store.ts              # PostgreSQL 저장소·자동 테이블 초기화·TTL 캐시
│               └── seed-cli.ts           # 55개 기본 장소 사전 Google 보강 CLI
├── lib/
│   ├── api-spec/openapi.yaml             # OpenAPI 3.1 단일 API 계약
│   ├── api-zod/                          # Orval 자동 생성 Zod 스키마 & TS 타입
│   ├── api-client-react/                 # Orval 자동 생성 TanStack Query 훅 + custom-fetch
│   └── db/                               # Drizzle ORM 설정 및 PostgreSQL 테이블 스키마
│       └── src/
│           ├── index.ts                  # pg.Pool + Drizzle 인스턴스 초기화
│           └── schema/places.ts          # 5개 핵심 테이블 정의
└── docs/
    ├── ai-prompts.md                     # AI 프롬프트 전체 명세서
    ├── architecture-and-db.md            # 현재 문서
    └── region-expansion-guide.md         # DB 기반 신규 지역 확장 운영 가이드
```

---

## 3. 일정 생성 파이프라인 (`POST /api/travel/plan`)

```mermaid
sequenceDiagram
  participant Client as 브라우저 (planner.tsx)
  participant API as Express (/api/travel/plan)
  participant DB as PostgreSQL (store.ts)
  participant AI as AI Provider (ai-client.ts)
  participant Google as Google Places / Routes

  Client->>API: POST /api/travel/plan (+ x-ai-* 헤더)
  API->>DB: travel_plan_history 해시 조회 (24h TTL)
  alt 캐시 히트
    DB-->>API: 저장된 TravelPlan 반환
    API-->>Client: 즉시 응답 (~15ms)
  else 캐시 미스
    API->>Google: 선택 장소 중 미보강/만료 항목 Google Places 조회
    Google-->>DB: travel_places 갱신 (7d TTL)
    par 병렬 컨텍스트 준비
      API->>DB: travel_seasonal_cache 조회 (3d TTL)
      opt 미스 시
        API->>AI: 계절·팝업·이벤트 웹 검색
        AI-->>DB: travel_seasonal_cache 저장
      end
    and
      API->>DB: travel_places.ai_tips 조회 (30d TTL)
    end
    API->>AI: 세부 일정 초안 생성 (선택 장소 + DB 카탈로그 + 계절 + 리뷰/팁)
    AI-->>API: 일자별 초안 JSON (placeId, slotLabel, reason, tips)
    API->>API: 미등록 ID·중복·제외 장소 필터링
    API->>Google: 일자별 연속 구간 도보 경로 조회 (travel_routes 7d TTL 캐시)
    API->>API: scheduleDay()로 실제 도보 시간·영업시간·충돌 재계산
    API->>DB: travel_plan_history 저장 (24h TTL) + ai_tips 저장 (30d TTL)
    API-->>Client: 최종 TravelPlan 응답
  end
```

- **AI 장애 / 키 미설정 시 Fallback**: `requestAiItineraryDraft`가 실패하거나 AI 키가 없으면 규칙 기반 스케줄러(`generatePlan`)로 자동 전환해 일정 생성이 중단되지 않습니다.
- **무계획력 100% 처리**: 일정을 강제 배치하지 않고 계절·팝업 요약과 후보 장소만 제공합니다.

---

## 4. API 엔드포인트 일람

모든 엔드포인트는 `/api` prefix 아래에 마운트됩니다.

| Method | Path | 설명 | 주요 외부/DB 연동 |
| --- | --- | --- | --- |
| `GET` | `/api/healthz` | 서버 헬스 체크 | - |
| `POST` | `/api/travel/ai-key/verify` | 프로바이더별 AI API 키 연결 테스트 | OpenAI / Gemini / Anthropic `/models` |
| `GET` | `/api/travel/catalog` | 전체 장소 목록(기본 55곳 + 사용자 추가 장소) 및 서비스 상태 | `travel_places`, `travel_official_cache` |
| `GET` | `/api/travel/places/search` | Google Places 실시간 장소 검색 (`q`, `region`) | Google Places `searchText` |
| `POST` | `/api/travel/places/custom` | 검색한 장소를 DB에 영구 등록/업데이트 | `travel_places` (`source: 'search'`) |
| `GET` | `/api/travel/places/:id` | 단일 장소 최신 상세(영업시간·리뷰·사진) on-demand 조회 | `travel_places`, Google Places |
| `POST` | `/api/travel/official` | 공식 사이트 운영시간·휴무·예약 이중 검증 | `travel_official_cache`, OpenAI Web Search + HTML 대조 |
| `POST` | `/api/travel/plan` | Hybrid AI 세부 일정 생성 (또는 24h DB 캐시 반환) | `travel_plan_history`, `travel_seasonal_cache`, `travel_routes`, AI, Google Routes |
| `POST` | `/api/travel/requests` | 자연어 대화형 일정 수정 요청 해석 | AI Provider |
| `GET` | `/api/travel/map` | 일자별 Google 정적 지도 이미지 서버 프록시 | Google Static Maps (`GOOGLE_MAP_KEY` 비노출) |
| `GET` | `/api/travel/photo/:id` | 장소 대표 사진 서버 프록시 | `travel_places.photo_name`, Google Places Media |

### 커스텀 AI 설정 헤더 (`lib/api-client-react/src/custom-fetch.ts`)
브라우저 `localStorage` (`pplan-ai-settings-v1`)에 저장된 설정을 모든 `/api/*` 요청에 자동 첨부합니다.
- `x-ai-provider`: `openai` | `gemini` | `anthropic`
- `x-ai-api-key`: 사용자 입력 API 키 (미전달 시 서버 환경변수 사용)
- `x-ai-model`: 모델 ID (미전달 시 프로바이더 기본 모델 적용)
- `x-ai-effort`: `low` | `medium` | `high` | `xhigh`

---

## 5. PostgreSQL 데이터베이스 스키마

소스: `lib/db/src/schema/places.ts`, 저장소 로직: `artifacts/api-server/src/lib/travel/store.ts`

```mermaid
erDiagram
  travel_regions {
    text id PK
    text name UK
    text country
    double_precision center_lat
    double_precision center_lng
    integer search_radius
    jsonb bounds
    text address_pattern
    jsonb area_rules
    jsonb seasonal_focus
    integer sort_order
    boolean is_active
    timestamptz created_at
    timestamptz updated_at
  }

  travel_places {
    text id PK
    text source "curated | search"
    text region "오사카 | 교토 | 고베 | 나라"
    text area
    text category
    text name
    text description
    text search_query
    jsonb tags
    integer default_stay_minutes
    text google_id
    double_precision lat
    double_precision lng
    text address
    text maps_url
    text website_url
    double_precision rating
    integer user_rating_count
    text photo_name
    jsonb photo_authors
    jsonb opening_hours
    jsonb current_hours
    jsonb reviews
    jsonb ai_tips
    timestamptz ai_tips_checked_at
    text business_status
    text google_error
    timestamptz google_checked_at
    timestamptz created_at
    timestamptz updated_at
  }

  travel_routes {
    text cache_key PK "fromId:toId"
    text from_id
    text to_id
    text status "connected | unavailable"
    integer distance_meters
    integer duration_seconds
    text polyline
    text error
    timestamptz checked_at
  }

  travel_seasonal_cache {
    text cache_key PK "YYYY-MM:regions"
    text year_month
    jsonb regions
    text season_summary
    jsonb events
    timestamptz checked_at
  }

  travel_official_cache {
    text cache_key PK "placeId:dates"
    text place_id
    jsonb requested_dates
    jsonb result
    timestamptz checked_at
  }

  travel_plan_history {
    text input_hash PK "SHA-256(input + aiMeta)"
    jsonb input
    jsonb plan
    boolean ai_generated
    timestamptz checked_at
  }

  travel_regions ||--o{ travel_places : "region (name)"
  travel_places ||--o{ travel_routes : "from_id / to_id"
  travel_places ||--o{ travel_official_cache : "place_id"
```

### 테이블별 역할 및 TTL 캐시 정책

| 테이블 | Primary Key | 저장 내용 | 유효 기간 (TTL) | 만료 시 동작 |
| --- | --- | --- | --- | --- |
| `travel_regions` | `id` (`osaka`, `tokyo` 등) | 활성 여행 지역 메타데이터(중심 좌표, 검색 반경, 허용 bounds, 주소·구역 정규식, 계절 포커스, 정렬 순서) | 프로세스 메모리 60초 캐시 | DB 재조회 (신규 지역 추가 시 코드 배포 없이 1분 내 반영) |
| `travel_places` | `id` (`slug` 또는 `g-...`) | 큐레이션 초기 55곳 + 운영/사용자 검색 추가 장소, Google 상세/영업시간/리뷰, AI 꿀팁 | Google 정보: 성공 **7일** / 오류 **10분**<br>AI 꿀팁(`ai_tips`): **30일** | 상세 조회·일정 생성 시 Google Places 재조회 / AI 일정 생성 시 리뷰에서 꿀팁 재추출 |
| `travel_routes` | `fromId:toId` | 두 장소 간 Google 도보 거리(`distance_meters`), 소요시간(`duration_seconds`), 지도 경로(`polyline`) | 성공 **7일** / 오류 **5분** | 일정 생성 시 Google Routes API 재조회 |
| `travel_seasonal_cache` | `YYYY-MM:정렬된지역` | 여행 월·지역별 계절 요약(`season_summary`) 및 팝업·축제·일루미네이션 이벤트(`events`) | **3일** | AI 웹 검색(`searchSeasonalWithAi`) 재실행 |
| `travel_official_cache` | `placeId:날짜목록` | 공식 사이트 원문 대조 결과(`facts`, `sources`, `bookingUrl`, `warnings`) | **24시간** | 사용자가 공식 정보 확인 요청 시 재검색 |
| `travel_plan_history` | `SHA-256(정규화 input + provider + model + effort)` | 완성된 `TravelPlan` JSON과 원본 `TravelInput` | **24시간** | 동일 조건 재요청 시 즉시 반환, 만료 시 AI 재계획 |

### DB 연결 및 Serverless 풀링 (`lib/db/src/index.ts`)
- 연결 문자열 우선순위: `DATABASE_URL_POOLED` → `DATABASE_URL` → `POSTGRES_URL`
- Pool 설정: `max: process.env.VERCEL ? 5 : 10`, `idleTimeoutMillis: 10000`, `connectionTimeoutMillis: 10000`
- 자동 테이블 초기화: `ensureTables()`가 프로세스당 최초 1회 5개 테이블을 `CREATE TABLE IF NOT EXISTS`로 보장한 뒤 `ensureCuratedSeeds()`로 55개 기본 장소를 `ON CONFLICT DO UPDATE` 적재

---

## 6. 배포 및 인프라 구성 (Vercel + Neon Postgres)

### Vercel 풀스택 구성 (`vercel.json`)
- **Install**: `pnpm install --frozen-lockfile`
- **Build**: `pnpm run vercel-build`
  1. `artifacts/api-server/build.mjs`: `dist/index.mjs`(로컬/상시 서버용) + `dist/app.mjs`(Vercel Serverless용, worker transport 없음) 빌드
  2. `artifacts/osaka-ilttan`: `vite build` → `artifacts/osaka-ilttan/dist/public` 생성 (`PORT`/`BASE_PATH` 미설정 시 기본값 `5173`, `/` 사용)
- **Routing**:
  - `/api/(.*)` → `/api` (`api/index.mjs`, Fluid Compute, `maxDuration: 300`)
  - `/((?!api(?:/|$)).*)` → `/index.html` (정적 자산은 CDN 우선 서빙, SPA 경로 fallback)
- **Serverless 주의사항**: `process.env.VERCEL` 환경에서는 응답 종료 후 중단되는 fire-and-forget 백그라운드 보강 대신, `getCatalog()` 요청 시 미보강/만료 장소를 최대 12곳씩(동시 6개) 응답 전에 동기 배치 보강해 Neon DB에 저장하고, 상세 조회(`/api/travel/places/:id`)·일정 생성 시에도 on-demand 보강을 수행합니다.

### Neon Postgres (Vercel Marketplace)
- 무료 티어에서 5분 유휴 시 compute만 절전(scale-to-zero)되고, 다음 요청 시 0.3~1초 내 자동 복구(Auto-wake)되므로 장기 미사용으로 인한 서비스 중단이 없습니다.
- Vercel 프로젝트 Storage에 Neon을 연결하면 `DATABASE_URL` (pooled)이 자동 주입됩니다.

### 환경변수 및 보안
| 환경변수 | 필수 여부 | 용도 |
| --- | --- | --- |
| `DATABASE_URL` (또는 `DATABASE_URL_POOLED`) | 권장 (미설정 시 메모리 fallback) | PostgreSQL 연결 문자열 |
| `GOOGLE_MAP_KEY` | 필수 | Google Places, Routes, Static Maps, Photo 조회 (서버 전용) |
| `OPENAI_API_KEY` | 선택 | 기본 OpenAI 호출 및 공식 사이트 검증 (만료/미설정 시 UI `설정` 플로트에서 대체 가능) |
| `GEMINI_API_KEY` / `ANTHROPIC_API_KEY` | 선택 | 서버 기본 Gemini / Anthropic 키 (UI `설정` 플로트에서도 입력 가능) |

- **시크릿 보호**: `logger.ts`에서 `authorization`, `cookie`, `x-ai-api-key`, `x-openai-api-key` 헤더를 redact 처리하며, 오류 메시지도 `scrubSecrets()`로 모든 API 키 문자열을 `[비공개]`로 치환합니다.
