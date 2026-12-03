# P Plan in Osaka (피플랜)

날짜와 가고 싶은 랜드마크만 고르면, **AI가 계절·팝업 이벤트, 영업시간·휴무, 리뷰 꿀팁, 실제 도보 동선**까지 반영해 오사카·간사이 세부 여행 일정을 만들어주는 서비스입니다. **Y-AI 메이커톤에서 팀 14가 약 4시간 동안 제작한 초안을 기반으로, AI 일정 생성·PostgreSQL TTL 캐시·Multi-provider 설정·Vercel 풀스택 배포까지 고도화했습니다.**

- [라이브 서비스 (Vercel)](https://p-planner-one.vercel.app) · [메이커톤 초기 버전 (Replit)](https://p-plan.replit.app/)
- [발표 자료 다운로드 (PPTX)](docs/Osaka_Planner_Team14_Updated.pptx?raw=true) · [60초 시연 영상 (MP4)](docs/pplan-demo-60s.mp4?raw=true)
- 상세 문서: [AI 프롬프트 명세서](docs/ai-prompts.md) · [시스템 아키텍처 및 DB 명세서](docs/architecture-and-db.md) · [지역 확장 가이드](docs/region-expansion-guide.md)

## 왜 만들었나요?

가고 싶은 곳은 많은데, 어느 날 어떤 순서로 방문할지 정하려면 영업시간·정기 휴무·계절 이벤트·맛집 동선까지 일일이 찾아봐야 합니다. 같은 장소를 골라도 하루를 촘촘히 채우고 싶은 사람과 현지에서 즉흥적으로 움직이고 싶은 사람의 일정은 달라요. P Plan은 내가 고른 랜드마크를 출발점으로 삼아, 무계획력과 실제 이동 시간, 계절·리뷰 정보까지 함께 반영합니다.

## 주요 기능

- **AI 세부 일정 자동 작성** · 여행 날짜와 랜드마크, 선택 메모를 바탕으로 계절 요소(벚꽃·단풍·일루미네이션·팝업스토어), 시간대별 동선·식사·야경, 영업시간·휴무를 반영해 날짜별 일정을 구성합니다.
- **리뷰 기반 꿀팁 & AI 추천 장소** · Google 리뷰와 장소 특성에서 실전 팁(웨이팅·포토스팟·일몰 타이밍 등)을 추출해 제공하고, AI가 추천한 주변 맛집·카페·명소는 결과 화면에서 `내 일정 확정` 또는 `다른 곳 추천`으로 바로 조정할 수 있습니다.
- **간사이 55곳 큐레이션 + 실시간 장소 검색** · 오사카(40)·교토(6)·고베(5)·나라(4) 기본 장소 외에 Google Places 실시간 검색으로 원하는 장소를 DB에 바로 추가할 수 있습니다.
- **무계획력 조절 & 대화형 일정 수정** · 무계획력 슬라이더로 일정 밀도를 조절하고, 4단계에서 자연어로 조건을 입력해 AI와 대화하듯 일정을 수정할 수 있습니다.
- **실제 도보 경로 지도 & 운영정보 모달** · Google 도보 경로와 예상 이동 시간을 날짜별 지도로 확인하고, 장소별 운영시간·리뷰·공식 사이트 검증 정보를 깔끔한 모달로 조회합니다.
- **PostgreSQL 영구 저장 및 TTL 캐시** · 장소·리뷰(7일), AI 꿀팁(30일), 도보 경로(7일), 계절·팝업 이벤트(3일), 공식 정보·완성 일정(24시간)을 DB에 저장해 재사용하고 만료 시 자동 재조회합니다.
- **Multi-provider AI 설정 플로트** · 좌측 하단 `설정` 버튼에서 **OpenAI (`gpt-6-luna`) / Google Gemini (`gemini-4-hydrogen`) / Anthropic Claude (`claude-haiku-5-5`)** API 키, 모델, `effort`를 바로 설정·검증할 수 있어 서버 키가 만료되어도 재배포 없이 계속 사용할 수 있습니다.

## 사용 방법

1. **여행 기간과 취향 입력** · 여행 날짜와 선택 메모(예: 야경·로컬 라멘 위주)를 입력합니다.
2. **랜드마크 고르기** · 지역·카테고리 필터 또는 실시간 검색으로 가고 싶은 장소를 선택하고 무계획력을 조절합니다.
3. **세부 조건 지정(선택)** · 꼭 가고 싶은 장소나 고정 날짜·시간·체류 시간이 있다면 함께 지정합니다.
4. **AI 일정 확인 및 수정** · 계절·팝업 브리핑, 날짜별 세부 일정, 실제 도보 지도를 확인하고 방문 순서 변경·추천 확정·자연어 요청으로 다듬습니다.

## 구현 방식

| 구성 | 역할 |
| --- | --- |
| Multi-provider AI 엔진 | 계절·팝업 웹 검색, 세부 일정 초안 작성, 리뷰 꿀팁 추출, 대화형 자연어 수정, 공식 사이트 검증 (`OpenAI` / `Gemini` / `Anthropic`) |
| 규칙 기반 검증·스케줄러 | 실제 DB `placeId` 검증, Google 도보 시간 반영, 영업시간·휴무 충돌 계산, AI 미연동 시 fallback 일정 생성 |
| PostgreSQL + Drizzle ORM | 장소·리뷰·AI 팁·동선·계절 이벤트·공식 정보·일정 캐시 영구 저장 및 TTL 관리 (최초 실행 시 테이블·시드 자동 초기화) |
| Google Maps Platform | Places 장소 검색·운영시간·리뷰·사진, Routes 실제 도보 경로, Static Maps 서버 프록시 |
| React 19 + Vite 7 + Express 5 | pnpm monorepo 풀스택, OpenAPI 3.1 + Orval 타입 안전 API 클라이언트, Vercel Serverless + Neon Postgres 배포 |

## 60초 시연 영상 (메이커톤 초안)

[▶ 60초 시연 영상 보기](https://github.com/Johanan-Dream/p_planner/blob/main/docs/pplan-demo-60s.mp4) · [MP4 다운로드](docs/pplan-demo-60s.mp4?raw=true)

## 🌸 오사카를 함께 만든 팀 14

가고 싶은 곳을 모아 하나의 여행으로, 다섯 명의 아이디어를 모아 P Plan으로!

<table>
  <tr>
    <td align="center" width="150">
      <a href="https://github.com/munggae-dev">
        <img src="https://avatars.githubusercontent.com/u/107828911?v=4&amp;s=160" width="80" height="80" alt="munggae-dev 프로필 사진" /><br />
        <sub><b>munggae-dev</b></sub>
      </a><br />
      팀장
    </td>
    <td align="center" width="150">
      <a href="https://github.com/Johanan-Dream">
        <img src="https://avatars.githubusercontent.com/u/117050032?v=4&amp;s=160" width="80" height="80" alt="Johanan-Dream 프로필 사진" /><br />
        <sub><b>Johanan-Dream</b></sub>
      </a><br />
      팀원
    </td>
    <td align="center" width="150">
      <a href="https://github.com/lamp925">
        <img src="https://avatars.githubusercontent.com/u/173696154?v=4&amp;s=160" width="80" height="80" alt="lamp925 프로필 사진" /><br />
        <sub><b>lamp925</b></sub>
      </a><br />
      팀원
    </td>
    <td align="center" width="150">
      <a href="https://github.com/dkfhd655-jpg">
        <img src="https://avatars.githubusercontent.com/u/335981887?v=4&amp;s=160" width="80" height="80" alt="dkfhd655-jpg 프로필 사진" /><br />
        <sub><b>dkfhd655-jpg</b></sub>
      </a><br />
      팀원
    </td>
    <td align="center" width="150">
      <a href="https://github.com/1218yonghee-stack">
        <img src="https://avatars.githubusercontent.com/u/356849122?v=4&amp;s=160" width="80" height="80" alt="1218yonghee-stack 프로필 사진" /><br />
        <sub><b>1218yonghee-stack</b></sub>
      </a><br />
      팀원
    </td>
  </tr>
</table>

## 로컬 개발 시작하기

Node.js 24와 pnpm 10을 사용합니다. 저장소 루트에서 의존성을 설치합니다.

```bash
pnpm install --frozen-lockfile
```

### 환경변수 (`.env`)

저장소 루트에 `.env` 파일을 만들면 API 서버 실행 시 자동으로 로드됩니다. (`.env`는 Git에 커밋하지 않습니다.)

| 환경변수 | 필수 여부 | 용도 |
| --- | --- | --- |
| `GOOGLE_MAP_KEY` | 필수 | Google Places·Routes·지도·사진 조회 API 키 |
| `DATABASE_URL` | 권장 | PostgreSQL 연결 문자열 (미설정 시 메모리 캐시로 fallback) |
| `OPENAI_API_KEY` | 선택 | 서버 기본 OpenAI API 키 (미설정·만료 시 웹 좌측 하단 `설정`에서 입력 가능) |
| `GEMINI_API_KEY` | 선택 | 서버 기본 Google Gemini API 키 |
| `ANTHROPIC_API_KEY` | 선택 | 서버 기본 Anthropic Claude API 키 |

### 실행

프론트엔드 Vite 설정(`artifacts/osaka-ilttan/vite.config.ts`)에 `/api -> http://localhost:3001` 프록시와 기본 `PORT`/`BASE_PATH`가 포함되어 있습니다. 터미널 두 개에서 아래 명령을 실행합니다.

```bash
# 터미널 1 · API 서버
PORT=3001 pnpm --filter @workspace/api-server dev

# 터미널 2 · 웹 화면
PORT=5173 BASE_PATH=/ pnpm --filter @workspace/osaka-ilttan dev
```

브라우저에서 [http://localhost:5173](http://localhost:5173)을 엽니다.

- (선택) 로컬 Postgres에 55개 기본 장소의 Google 상세/리뷰 정보를 미리 채우려면 `pnpm --filter @workspace/api-server run seed-places`를 실행합니다.
- 스키마/타입 검증: `pnpm run typecheck`

## Vercel + Neon Postgres 배포

저장소 루트의 `vercel.json`과 `api/index.mjs`를 통해 프론트엔드와 Express API 서버를 단일 Vercel 프로젝트로 배포할 수 있습니다.

1. Vercel에서 저장소를 Import합니다. (루트 디렉터리 그대로 사용, Node.js 24, Fluid Compute 활성화 권장)
2. 프로젝트 **Storage → Marketplace → Neon (Free)** 를 연결합니다. (`DATABASE_URL` 자동 주입, 미사용 시 자동 절전 후 요청 시 자동 복구, 첫 요청 시 5개 테이블 및 55개 장소 자동 생성)
3. **Environment Variables**에 `GOOGLE_MAP_KEY` 및 필요 시 `OPENAI_API_KEY`를 추가하고 배포합니다.

## 관련 문서

- [AI 프롬프트 명세서](docs/ai-prompts.md)
- [시스템 아키텍처 및 DB 명세서](docs/architecture-and-db.md)
- [지역 확장 가이드](docs/region-expansion-guide.md)
- [QA 기록 (2026-11-15)](docs/qa-2026-11-15.md) · [3차 QA 기록](docs/qa-third-round-2026-11-15.md)
