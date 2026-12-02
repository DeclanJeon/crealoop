# `crealoop` — 공개 오픈소스 BYOC 대화형 SNS·콘텐츠 자율 학습 CLI 설계서

- **상태:** `APPROVED` (2026-12-03)
- **프로젝트/CLI 이름 (추천):** `crealoop` (`npx crealoop` / `npm i -g crealoop`) — *Creator + Closed Learning Loop*
- **저장 위치:** `./` (독립 오픈소스 저장소, 개인 비공개 워크스페이스와 100% 분리)
- **라이선스:** MIT (공개 오픈소스)
- **규모:** 프로젝트 (중대형)

---

## 1. 의도와 핵심 철학 (Intent & Why)

기존 개인 파일럿(`SNS/`)에서 검증한 **"제작 전 수요 가설·예측 고정 → 발행 후 실측 자동 수집 → 수요 미달 시 원인 진단 + 타인 아웃라이어 관찰·흡수 → 세컨드브레인 축적 → 다음 제작 전 과거 실수(G-ANTI) 강제 차단"** 닫힌 학습 회로를, 누구나 **본인 계정과 본인 API 키(BYOC, Bring Your Own Credentials)**만으로 1분 만에 설치·인증해 쓸 수 있는 공개 오픈소스 대화형 CLI로 제공한다.

1. **매체 무관 코어 + 플랫폼 어댑터:** 글(X·Threads), 이미지(Instagram), 숏폼·롱폼 영상(YouTube) 등 매체가 달라도 핵심 학습 회로는 하나이며, 수집·인증·지표 정규화만 `ProviderAdapter`로 분리한다.
2. **BYOC(본인 계정 직접 인증) 우선:** 중앙 서버나 공용 API 키 없이, 각 사용자가 자신의 Google OAuth / Meta Graph Token / X API / 로컬 Chrome CDP / LLM 키를 로컬에만 보관(`chmod 600`)하고 사용한다.
3. **기존 개인 환경 독립:** `python3`, `PyYAML`, `agbrowse`, `pi`, `/home/<user>/...`, 개인 페르소나 핸들을 코드에서 완전히 제거한다. 기존 레거시 상태 디렉터리(`state/`)는 향후 `crealoop`의 1개 로컬 프로파일로 연결할 수 있도록 데이터 호환성을 유지한다.

---

## 2. 목표 · 비목표 · 안티목표

### 목표 (Goals)
- **G1 (대화형 + 비대화형 듀얼 UX + 다국어 + 데모):** `@clack/prompts` 기반 대화형 TUI와 크론/스크립트용 비대화형 서브커맨드(`init`, `auth`, `doctor`, `draft`, `collect`, `review`, `memory`, `schedule`, `provider`, `demo`)를 모두 제공하며, 경량 `i18n`(`locale: "en" | "ko"`)과 인증 없이 10초 만에 전체 학습 루프를 체험하는 `crealoop demo` 샌드박스를 포함한다.
- **G2 (BYOC 로컬 자격증명 격리):** 일반 설정(`config.json`)과 시크릿(`credentials.json`, POSIX `0600`)을 분리하고 `"env:VAR_NAME"` 간접 참조를 지원한다.
- **G3 (Tier-1 4종 + 확장 후보 5종):** v1 Tier-1 플랫폼(**YouTube 롱폼·쇼츠, Instagram, X, Threads**)을 완전 지원하고, 확장 후보 5종(**TikTok, Reddit, LinkedIn, Facebook, Custom/CSV**)을 동일 `ProviderAdapter` 레지스트리로 수용한다.
- **G4 (LLM 프로바이더 자유 선택):** 로컬 에이전트 CLI(`claude`, `codex`, `pi`, `gemini`, `opencode`) 자동 감지 및 REST API(`openai`, `anthropic`, `gemini`, `openai-compatible`/Ollama/OpenRouter)를 모두 지원하는 `LlmAdapter`를 제공한다.
- **G5 (자립형 세컨드브레인 메모리):** Python 없이 순수 Node/TS로 `./memory/` 또는 사용자 Obsidian 볼트에 단방향 미러링(`## Notes`/`## 메모` 보존, `E2+` `verified` 규칙 및 `locked` Anti-pattern만 교훈 노트 승격)하며 선택적 `post_sync_cmd` 훅을 제공한다.
- **G6 (재발 차단 QA · 시크릿 마스킹 · 크로스플랫폼 자동화):** 발행 전 `G-DEMAND`·`G-ANTI`·`G-HOOK`(영상·캐러셀용) 게이트, LLM 전송 전 PII/시크릿 자동 마스킹(`redact`) + `--dry-run-prompt`, `init` 시 자동 `.gitignore` 등록, `queue-only` → `auto` 2단 하이브리드 자동화, OS별 스케줄러(`systemd --user` / macOS `launchd` / Windows `schtasks` / 포그라운드 `watch`)를 제공한다.

### 비목표 (Non-Goals)
- 실제 게시·답글·좋아요·팔로우·DM·계정 설정 변경의 자동화 (전 플랫폼 읽기 전용 + 초안·분석·기억까지만).
- 중앙 SaaS 서버, 사용자 텔레메트리, 공용 OAuth 프록시 서버 운영.
- v1 로컬 웹 GUI 대시보드 (v2 `crealoop ui` 플러그인을 위한 데이터 계약만 유지).
- 프롬프트/스킬 본문의 무인 덮어쓰기 (E3 승격 후보만 패치 제안서 생성 → 사람 승인).

### 안티목표 (Anti-Goals)
- **시크릿 유출:** Git·메모리 노트·로그·에러 메시지에 API 키/OAuth 토큰 노출.
- **계정 리스크:** 공격적 무인 크롤링, X 검색 쿼리 과다, 열린 사용자 브라우저 탭 훼손.
- **자기오염:** `E0`/`E1`/`undersampled` 관측의 교훈 승격, 사용자 `## Notes`/`## 메모` 덮어쓰기.
- **특정 OS/개인 환경 종속:** `python3`, `agbrowse`, `pi` 또는 특정 OS 전용 명령을 필수 의존성으로 강제.

---

## 3. 검토한 대안과 선택 (Approaches)

| 안 | 구조 | 장점 | 트레이드오프 | 판정 |
|---|---|---|---|---|
| **안 A. 범용 npm 대화형 CLI (채택)** | Node/TS 단일 패키지 (`@clack/prompts` + `yaml` + 선택적 `playwright-core`), BYOC 마법사, API+CLI LLM 지원 | `npx crealoop` 1줄 실행; 비개발자·개발자 모두 접근 가능; API/Manual 전용 사용자는 브라우저 바이너리 불필요 | `tsc` 빌드 및 OAuth 로컬 콜백 서버 구현 필요 | **채택** |
| **안 B. Zero-dep Agent-First CLI** | Node 내장 `readline` + 에이전트 스킬(`SKILL.md`) 번들 | 의존성 0 | API 키만 가진 사용자 배제, TUI 품질·온보딩 직관성 저하 | **기각** |
| **안 C. CLI + 로컬 웹 UI 동시 구축** | 안 A + `localhost` 차트/대시보드 서버 | 비개발자 시각화 최상 | 초기 개발 범위 2~3배 증가 (v2 `crealoop ui`로 분리) | **v2 보류** |

---

## 4. BYOC 자격증명 & 인증 아키텍처

### 4.1 설정·시크릿·상태 경로 분리
- **전역/프로파일 설정 (`config.json`):** Linux/macOS `~/.config/crealoop/config.json`, Windows `%APPDATA%\crealoop\config.json` (또는 `--workspace <dir>` 내 `.crealoop/config.json`). 다중 프로파일(`profiles.<name>`)과 언어 설정(`locale: "en" | "ko"`)을 지원한다.
- **시크릿 저장소 (`credentials.json`) & 자동 `.gitignore`:** 같은 디렉터리에 분리 저장, 생성/수정 시 POSIX `0600` 강제. 값은 평문 대신 `"env:YOUTUBE_CLIENT_SECRET"` 같은 환경변수 참조를 우선 권장하며, CLI 출력 시 앞 4자 외 마스킹(`sk-a****`). Git 저장소 내부에서 `init` 실행 시 `credentials.json`, `.crealoop/credentials.json`, `browser-profile/`를 `.gitignore`에 자동 추가한다.
- **킬스위치:** `~/.config/crealoop/paused` 존재 시 `collect`·`review` 즉시 `exit 0`.
- **학습 상태 (`state/`) 및 레거시 호환 스키마 `(설계 제안)`:**
  - `crealoop`은 기존 레거시 상태 디렉터리(`state/`) 스키마를 네이티브 정본으로 채택한다(`crealoop init --import-state <path>`로 기존 폴더 그대로 연결 가능):
    - `ledger/<lane>/posts.jsonl`: `{id, lane, platform, url, posted_at, format, hook_text, lane_inferred?, unpredicted?, snapshot:{at, window_bucket, impressions, likes, replies, reposts, saves?, ctr?, avg_view_pct?, kpi:{name,value}}}`
    - `ledger/<lane>/predictions.jsonl`: `{id, post_id, draft_id?, status:"active"|"expired"|"canceled", made_at, hook_text, title?, thumbnail_text?, opening_3s?, duration_sec?, kpi, p10, p50, p90, confidence, kill_condition, observe_at, result?:{actual,error,in_interval,recorded_at}}`
    - `queue/pending-review.jsonl`: `{id, lane, post_id, reason:"miss"|"win_outlier"|"weekly_meta", status:"pending"|"done"|"failed", created_at, window_bucket, summary}`
    - `queue/health.json`: `{status:"ok"|"cdp_offline"|"auth_expired"|"lock_timeout"|"parser_error"|"circuit_breaker_tripped"|"review_failed", consecutive_parser_failures, last_error?, updated_at}`
    - `playbook/<lane>/rules.yaml`: `{rules:[{id, statement, mechanism, lane, status, evidence_grade, count?, last_validated}]}`
    - `playbook/<lane>/anti-patterns.yaml`: `{anti_patterns:[{id, statement, status:"candidate"|"locked", count, last_validated, keywords?, pattern?}]}`
    - `playbook/<lane>/compost.yaml`, `calibration/predictions.csv` (`date,lane,kpi,p10,p50,p90,actual,in_interval,bias_dir`), `proposals/<YYYY-MM>-patch.md`.

### 4.2 플랫폼별 인증 & 수집 매트릭스

| 구분 | 플랫폼 | 지원 인증/수집 모드 (우선순위) | 핵심 수집 지표 & 4단계 퍼널 매핑 | 관측창 (`golden_window`) / 최소 표본 |
|---|---|---|---|---|
| **Tier-1** | **YouTube** (롱폼·쇼츠) | ① **브라우저 세션 자동 감지 (Zero-Key)**: 로그인된 `studio.youtube.com`에서 채널·CTR·유지율·조회수 즉시 수집<br>② **Guided Google OAuth2**: GCP 딥링크 + `~/Downloads/client_secret_*.json` 자동 임포트 → `youtube.readonly` + `yt-analytics.readonly`<br>③ **Manual/CSV** | `views`, `impressions` → Distribution<br>`ctr` → Stop<br>`avg_view_pct` / `avg_view_duration` → Dwell<br>`likes`, `comments`, `shares`, `subs_gained` → Amplify | `24-48h` / `1,000 impressions` (또는 `300 views`) |
| **Tier-1** | **Instagram** (릴스·캐러셀·피드) | ① **브라우저 세션 자동 감지 (Zero-Key)**: 로그인된 `instagram.com` 읽기 전용 수집<br>② **Meta Graph API Token**: 비즈니스/크리에이터 Insights (`instagram_basic`, `instagram_manage_insights`), 만료 7일 전 경고<br>③ **Manual/CSV** | `reach` / `views` → Distribution<br>`likes` → Stop<br>`avg_watch_time`(릴스) → Dwell<br>`comments`, `shares`, `saves` → Amplify | `24-48h` / `300 reach` |
| **Tier-1** | **X** | ① **브라우저 세션 자동 감지 (Zero-Key)**: `x.com/i/account_analytics/content` 네트워크+DOM 파싱 및 프로필 폴백(다국어 계정은 `activeDrafts` 매칭 우선 + 문자 비율 판별)<br>② **X API v2 Bearer/OAuth Token** (보유자용)<br>③ **Manual/CSV** | `impressions` → Distribution<br>`likes` → Stop<br>`detail_expands` / `profile_visits` → Dwell<br>`replies`, `reposts`, `bookmarks` → Amplify | `2-6h` / `300 impressions` |
| **Tier-1** | **Threads** | ① **브라우저 세션 자동 감지 (Zero-Key)**: `threads.com/insights` 조회수 네트워크+DOM 파싱 및 프로필 폴백<br>② **Meta Threads Graph API Token**: Threads Insights 읽기 전용<br>③ **Manual/CSV** | `views` → Distribution<br>`likes` → Stop<br>`replies`, `reposts`, `quotes` → Amplify | `2-6h` / `300 views` |
| **Extensible** | **TikTok · Reddit · LinkedIn · Facebook · Custom** | 공통 `ProviderAdapter` 플러그인 슬롯 + 내장 `manual`/`csv` 즉시 사용 가능 (API/OAuth 커넥터는 레지스트리에 등록) | 어댑터별 정규화 지표 (`evidence_status: skeleton` 자동 라벨링) | 플랫폼별 기본값 (보수적 `24h` / `300`) |

### 4.3 브라우저 드라이버 & LLM 프로바이더 (`LlmAdapter`) `(설계 제안)`
- **브라우저 드라이버 추상화 (`BrowserDriver`):** 기본 내장 시스템 Chrome+CDP(`cdp`)를 1순위로 사용해 외부 도구 설치 없이 동작하며, 이미 `playwright`, `agbrowse`, `obscura`가 설치된 환경은 자동 감지해 선택(`browser_driver: "auto"|"cdp"|"playwright"|"agbrowse"|"obscura"`)할 수 있다.
- **`cli` 어댑터 (`LlmAdapter`):** `claude --print`, `codex`, `pi --print --no-session`, `gemini`, `opencode`, 또는 사용자 커스텀 `[bin, ...args]` 자동 감지 후 실행.
- **`api` 어댑터 (`LlmAdapter`):** `openai`, `anthropic`, `gemini`, `openai-compatible`(`baseUrl` 지원 → Ollama, OpenRouter, LM Studio 등 로컬/서드파티 엔드포인트 연결).
- **LLM 제로-키 폴백 & 전송 전 마스킹(`redact`):** 로컬 CLI도 API 키도 없는 입문자는 `crealoop review --export-prompt`로 복붙용 프롬프트를 생성해 웹 AI에 묻고, 응답 JSON을 `crealoop review --apply <file>`로 반영할 수 있다. 모든 `LlmAdapter.complete()` 호출과 `--export-prompt` 직전에 `redactText()`가 API 키(`sk-*`, `sk-ant-*`, `AIza*`, `ya29.*`, `ghp_*`, `Bearer *`), 이메일, 전화번호, 사용자 홈 경로(`/home/<user>`, `/Users/<user>`, `C:\Users\<user>`)를 결정적으로 마스킹하며, `crealoop review --dry-run-prompt`로 전송될 마스킹 프롬프트를 사전 확인할 수 있다.
- **단일 입출력 계약:** `cli`, `api`, 수동 브리지 **모두 순수 텍스트 입력 → 구조화 JSON 출력(`ReviewOutput`) 계약**을 사용한다(`cli`가 디스크를 직접 수정하지 않음). `ReviewOutput` = `{ bottleneck, peak_moment, deltas, rule_updates, anti_pattern_updates, ab_drafts, new_predictions, five_line_log, e3_proposals? }`. `crealoop`이 JSON을 검증한 뒤 `state-lock` 하에서 결정적으로 `state/`에 반영한다.

### 4.4 제로-마찰 브라우저 자동 온보딩 & 실전 보완 5가지
1. **30초 브라우저 세션 자동 연결 & 2FA/Passkey/CAPTCHA 준수:** CLI가 비밀번호를 묻거나 자동 입력·CAPTCHA 우회를 시도하지 않는다(Google 차단 및 보안 위험 방지). `init` 시 열린 CDP 포트(`9222~9229`)를 먼저 스캔해 이미 로그인된 브라우저가 있으면 즉시 연결(`attach`)하고, 없으면 시스템 Chrome을 **전용 격리 프로필(`~/.config/crealoop/browser-profile/`)**로 **보이는 창(headed)**으로 띄워 기존 Chrome `SingletonLock` 충돌을 피한다. 미로그인 플랫폼만 로그인 페이지를 열고 사용자가 Google 원클릭·2FA·Passkey를 직접 통과하면 CLI가 로그인 완료를 자동 감지(`waitForLoggedIn`)해 다음 단계로 이어간다.
2. **네트워크 응답 인터셉트 1순위 + 다국어 DOM 2순위:** YouTube Studio·X·Threads·Instagram은 언어 설정마다 DOM 텍스트가 달라진다. 수집기는 페이지 로딩 중 발생하는 내부 JSON/GraphQL 응답을 읽기 전용 인터셉트(`page.on('response')`)해 언어 무관하게 정확한 수치(YouTube CTR·유지율, Threads 조회수 등)를 추출하고, 실패 시 다국어 DOM 폴백을 사용한다.
3. **다중 브랜드 채널 고정:** Google 계정 1개에 여러 YouTube 채널(브랜드 계정)이 있을 때 `init` 중 감지된 채널 목록에서 선택해 `channel_id`(`UC...`)를 고정한다.
4. **세션 만료 원클릭 복구 (`crealoop auth repair`):** 백그라운드 수집 중 `auth_expired` 발생 시 서킷브레이커를 건드리지 않고 대시보드에 경고를 띄우며, 사용자가 `crealoop auth repair`를 실행하면 만료된 플랫폼 창만 자동으로 띄워 재로그인 즉시 정상 복구한다.
5. **공식 API/OAuth 반자동 설정 (`Guided OAuth`):** 공용 OAuth Client Secret을 오픈소스에 내장하면 Google 검증 제한·할당량 고갈 문제가 생기므로 BYOC를 유지하되, `crealoop auth youtube --api` 실행 시 이미 로그인된 브라우저로 GCP 콘솔 딥링크(API 활성화 → OAuth 생성)를 순서대로 열고 **`~/Downloads/client_secret_*.json` 파일을 자동 감시해 복붙 없이 자동 임포트** + PKCE 로컬 콜백 승인으로 마무리한다.

---

## 5. 대화형 CLI UX & 5단계 닫힌 학습 루프

```text
$ npx crealoop
  ├─ 미초기화 → 대화형 init 마법사 자동 진입
  └─ 초기화됨 → 상단 상태 배너(Health · Pending Queue · Calibration 적중률) + 메뉴 선택:
       1) Draft   — Stage 0 기억 프리로드 + 수요/예측 고정 + G-DEMAND/G-ANTI 검증
       2) Collect — Stage 1 무LLM 지표 수집 + 48h 초안 바인딩/만료 + 채점 + 큐잉
       3) Review  — Stage 2 이벤트 기반 회고(D5 아웃라이어 프리페치 + 스냅샷 롤백)
       4) Memory  — Stage 3 세컨드브레인 동기화 & E2+/locked 교훈 확인
       5) Doctor  — BYOC 토큰·CDP·LLM·스케줄러 상태 진단
       6) Auth / Provider / Schedule — 계정 재인증, 플랫폼 추가, 자동 스케줄 관리
       7) Demo — 인증 없이 10초 만에 전체 학습 루프 샘플 체험 (`crealoop demo`)
```

### 5.1 핵심 CLI 명령어
- `crealoop init [--workspace <dir>] [--lang en|ko] [--non-interactive]`: 프로파일·언어(`LANG`/`LC_ALL` 자동 감지 + `--lang` 오버라이드)·플랫폼·레인(예: `yt-ko-main`, `x-en-main`)·인증·LLM·메모리 경로 대화형 설정 및 `.gitignore` 시크릿 경로 자동 등록.
- `crealoop demo`: 인증·API 키 없이 임시 격리 워크스페이스에서 샘플 게시물 수집 → 미달 진단·아웃라이어 비교 → `G-ANTI` 재발 차단 → 대시보드 생성까지 10초 만에 시연하는 체험 모드.
- `crealoop auth [youtube|instagram|x|threads|<provider>|repair] [--api]`:
  - 기본: 브라우저 세션 자동 감지 또는 격리 프로필 창을 열어 로그인 완료 자동 감지(`waitForLoggedIn`). `repair`는 만료된 플랫폼만 재로그인 복구.
  - `--api`: 공식 OAuth2(`~/Downloads/client_secret_*.json` 자동 감시 + PKCE 콜백) 또는 API 토큰 입력+즉시 검증(`verifyAuth`).
- `crealoop doctor [--json]`: 설정/시크릿 파일 권한(`0600`), OAuth 만료 임박, CDP 포트, LLM 호출 가능 여부, 스케줄러 상태 일괄 점검.
- `crealoop draft [--lane <id>] [--mode regular|quick]`:
  - **Stage 0:** 해당 레인의 `rules.yaml` + `anti-patterns.yaml` + 최근 예측 3건 + 메모리 교훈을 출력/주입.
  - 수요 가설 + `p10 <= p50 <= p90` + 폐기 조건(및 YouTube·릴스·캐러셀 레인의 경우 선택적 미디어 필드 `title`, `thumbnail_text`, `opening_3s`, `duration_sec`)을 입력받고 **`G-DEMAND` + `G-ANTI` + `G-HOOK`** 결정적 검사를 수행한다 (`G-DEMAND`: `regular` 누락 시 `FAIL`, `quick`은 `WARN` / `G-ANTI`: `anti-patterns.yaml`의 `status === "locked"` 항목의 `keywords`·`pattern` 정규식 대조, 일치 시 `FAIL` 차단 / `G-HOOK`: 영상 레인에서 `hook_text`와 `title`+`opening_3s` 모두 비면 `regular` `FAIL`, `opening_3s` 누락 또는 `title`/`thumbnail_text`와 키워드 정합성 부족 시 `WARN`).
  - 통과 시 `predictions.jsonl`에 `post_id: null`, `draft_id`, `status: "active"` 초안 예측 등록.
- `crealoop collect [--dry-run] [--lane <id>] [--manual|--csv <file>]`:
  - **Stage 1:** `pause_file` 확인 → 원자적 `linkSync` PID 락 → `ProviderAdapter.collectOwnPosts()` 실행 → `(lane, post_id, window_bucket)` 멱등 적재 → 48h 내 초안 바인딩(URL/ID 일치 → 정규화 `hook_text` 앞 20자 → 토큰 Jaccard ≥ 0.6) 및 미매칭 >48h 만료(`expired`).
  - **채점 & 트리거 (`(설계 제안)`):** 관측창(`golden_window`: X/Threads `6h`, YouTube/IG `24h`) 경과 후 **게시물당 최신 스냅샷 1건**만 평가한다. 표본 미달(`impressions < min_sample`)이면 `miss`(병목=`Distribution` 고정, 하위 퍼널 결론 금지), `actual < p10` 또는 `< 0.5 * baselineMedian`이면 `miss`, `actual > p90` 또는 `>= 3 * baselineMedian`이면 `win_outlier`로 큐잉한다. 레인별 기본 KPI: YouTube `views`(보조 `ctr`/`avg_view_pct`), Instagram `reach`, X JP `likes`, X KR `replies`, Threads `replies`(레인별 오버라이드 가능).
  - 인증 만료(`auth_expired`)나 CDP 오프라인(`cdp_offline`)은 파서 서킷브레이커를 증가시키지 않고 `health.json`에 기록 후 종료.
- `crealoop review [--mode queue-only|auto] [--dry-run] [--dry-run-prompt] [--export-prompt] [--apply <file>]`:
  - **Stage 2:** 큐 `pending` 0건이면 LLM 호출 없이 종료(`health !== ok`면 대시보드만 갱신). `queue-only`면 메모리 동기화만 실행. `auto`면 레인당 `max_reviews_per_run`(기본 3)개씩 `ProviderAdapter.fetchOutliers()`(X 총 5쿼리 상한+해시태그 폴백, YouTube Data API search, Threads/IG 30일 필터) 프리페치 → `redactText()` 마스킹(`--dry-run-prompt` 시 여기서 프롬프트 출력 후 종료) → `state-lock` 획득 + `state/` 전체 스냅샷 백업 → `LlmAdapter.complete()` JSON 반환 → `crealoop`이 결정적 반영 후 `stateCheck()`(JSONL 파싱, 필수 필드, `p10 <= p50 <= p90`, 고아 예측 검사, `predictions.csv` 헤더) 검증(실패 시 스냅샷 원복 + `failed` 기록) → 성공 시 `memory sync`.
  - **증거 등급 승격 기준 (`E0–E3`):** `E0`(단일 관측/표본 미달) → `E1`(1회 실험) → `E2`(동일 변수 ≥ 3회 일관 + 효과 > `1.5×MAD` + 반례 0 → `verified` 플레이북·교훈 승격) → `E3`(서로 다른 주제·기간 재현 + 반례 0 → `proposals/<YYYY-MM>-patch.md` 패치 제안서 생성).
- `crealoop memory [sync|show]`:
  - **Stage 3 (`(설계 제안)` 고정 레이아웃):** `<memory_root>/02_Areas/01_SNS-Growth/{00_Dashboard.md, 01_Playbook-<lane>.md, 02_Weekly/<YYYY-Www>-<lane>.md}`로 단방향 미러링하며 기존 `## Notes` / `## 메모` 블록 원문을 보존한다. **`E2`/`E3` `verified` 규칙 및 `status: "locked"` Anti-pattern만** `<memory_root>/03_Resources/lessons/<YYYY-MM-DD>-<slug>.md`로 승격한다(`last_validated` 고정 날짜로 중복 생성 방지). 선택적 `post_sync_cmd` 실행.
- `crealoop schedule [install|status|remove|watch]`:
  - Linux `systemd --user`, macOS `launchd` plist, Windows `schtasks` 생성/등록, 또는 어디서나 동작하는 포그라운드 `crealoop schedule watch` 데몬 실행.
- `crealoop provider [list|add|test]`: 확장 후보 플랫폼(`tiktok`, `reddit`, `linkedin`, `facebook`, `custom`) 추가 및 `manual`/`csv`/커스텀 어댑터 테스트. (M3에서는 4종 모두 `manual`/`csv` + 플랫폼 기본 `golden_window`/`min_sample` 슬롯으로 기본 제공하며 커뮤니티 API/CDP 커넥터 확장 가능.)

### 5.2 핵심 TypeScript 인터페이스
- `ProviderAdapter`: `{ id, tier: 'tier1'|'extensible', authModes, defaultWindowHours, defaultMinSample, verifyAuth(ctx), collectOwnPosts(ctx), fetchOutliers(ctx) }`
- `LlmAdapter`: `{ id, kind: 'cli'|'api', isAvailable(ctx), complete(prompt, ctx) }`
- `NormalizedPostSnapshot`: `{ id, lane, platform, url, posted_at, format, hook_text, lane_inferred?, unpredicted?, snapshot: { at, window_bucket, impressions, likes, replies, reposts, saves?, ctr?, avg_view_pct?, kpi: { name, value } } }`

---

## 6. 기술 스택 & 오픈소스 패키지 구조

- **런타임 & 언어:** Node.js `>= 20`, TypeScript (ESM, `tsc` → `dist/`, `bin: { "crealoop": "./dist/cli.js" }`), 테스트 `node:test` + `node:assert/strict`.
- **의존성 원칙:** 최소 핵심 의존성만 사용 — `@clack/prompts` (대화형 TUI), `yaml` (순수 JS YAML 파서, Python 불필요), `playwright-core`는 `optionalDependencies`로 두어 YouTube OAuth·API·Manual 전용 사용자는 브라우저 관련 설치 없이 가볍게 실행 가능.
- **패키지 구조:**
```text
crealoop/
├─ package.json            # bin: crealoop, MIT, engines >=20
├─ tsconfig.json
├─ LICENSE                 # MIT
├─ README.md               # 영문/한국어 빠른 시작 + BYOC 인증 가이드
├─ CONTRIBUTING.md         # 새 ProviderAdapter / LlmAdapter 기여 가이드
├─ .github/workflows/ci.yml
├─ src/
│  ├─ cli.ts               # 진입점 & 대화형 메인 메뉴
│  ├─ i18n/                # index, en, ko 경량 다국어 사전
│  ├─ commands/            # init, auth, doctor, draft, collect, review, memory, schedule, provider, demo
│  ├─ core/                # config, credentials(0600), redact, lock, state, matching, scorer, rollback
│  ├─ browser/             # cdp-client, driver (cdp/playwright/agbrowse/obscura)
│  ├─ auth/                # browser-auth (zero-key & repair), guided-oauth (Downloads watcher + PKCE)
│  ├─ providers/           # registry, network-dom-helpers, youtube, instagram, x, threads, outliers, manual-csv, extensible
│  ├─ llm/                 # contract, adapters (cli-runner, openai, anthropic, gemini, openai-compat, zero-key)
│  ├─ memory/              # markdown-mirror (## Notes/## 메모 보존), lesson-promoter (E2+/locked)
│  ├─ qa/                  # g-demand, g-anti, g-hook
│  └─ scheduler/           # systemd, launchd, schtasks, watch
└─ tests/                  # mock HTTP/OAuth/CDP/LLM 기반 단위·통합 테스트
```

---

## 7. 설계 고정 vs 빌더 위임 경계

| 구분 | 내용 |
|---|---|
| **설계 고정** | `crealoop` 패키지 위치(`01_Persnal_Work/crealoop/`) 및 개인 `SNS/` 저장소와 100% 분리; BYOC `config.json` vs `credentials.json(0600)` 분리 + 자동 `.gitignore`; Tier-1 4종(YouTube·Instagram·X·Threads) + Extensible 5종 레지스트리; CLI+API `LlmAdapter` + `redactText()` + `--dry-run-prompt`; 순수 JS 메모리(`## Notes`/`## 메모` 보존 + `E2+`/`locked`만 승격); `G-DEMAND`/`G-ANTI`/`G-HOOK`; `crealoop demo`; `locale: "en"\|"ko"`; `state-lock` + 스냅샷 롤백 |
| **빌더 위임** | `@clack/prompts` 세부 문구·컬러 스타일; YouTube/Meta Graph API 페이지네이션 세부 구현; 각 OS 스케줄러 템플릿 세부 포맷 |

---

## 8. 단계적 마일스톤 & 검증 기준

1. **M1 (코어 + 대화형 CLI + Manual/CSV + 메모리 + QA + 데모):** `init`(자동 `.gitignore` + `i18n`), `draft`(`G-DEMAND`/`G-ANTI`/`G-HOOK`), `collect --manual|--csv`, `review`(`redactText` + `--dry-run-prompt`), `memory`, `doctor`, `demo` 구현 및 `node:test` 100% 통과.
2. **M2 (브라우저 자동 온보딩 + Tier-1 라이브 수집기):** `BrowserDriver`(내장 CDP + 선택적 `playwright`/`agbrowse`/`obscura`), 네트워크 응답 인터셉트+다국어 DOM 폴백(YouTube Studio·Instagram·Threads·X), `auth repair`, `Guided OAuth`(`~/Downloads` 감시 + PKCE) + Meta Graph API, D5 아웃라이어 프리페치 구현 및 모의(Mock) 테스트 통과.
3. **M3 (확장 프로바이더 + 크로스플랫폼 스케줄러 + OSS 릴리스 준비):** TikTok/Reddit/LinkedIn/Facebook/Custom 슬롯, `systemd`/`launchd`/`schtasks`/`watch`, `README`/MIT/`ci.yml` 정비 및 기존 레거시 상태 디렉터리 프로파일 호환성 드라이런 검증.
