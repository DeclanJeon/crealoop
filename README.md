<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/banner-light.svg" />
    <img alt="crealoop — Closed-Loop Content Learning CLI" src="./assets/banner-dark.svg" width="100%" />
  </picture>
</p>

<p align="center">
  <img src="./assets/icon.svg" alt="crealoop icon" width="72" height="72" />
</p>

<h1 align="center">crealoop</h1>

<p align="center">
  <strong>Open-source, local-first BYOC interactive CLI for closed-loop content learning across social platforms.</strong><br/>
  <sub>Bring Your Own Credentials · Browser-First Auth · Calibrated Predictions · Jev Semantic QA · Second Brain Memory</sub>
</p>

<p align="center">
  <a href="https://github.com/DeclanJeon/crealoop/actions/workflows/ci.yml"><img src="https://github.com/DeclanJeon/crealoop/actions/workflows/ci.yml/badge.svg" alt="CI Status" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-22D3EE.svg" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D20-34D399.svg" alt="Node.js >= 20" />
  <img src="https://img.shields.io/badge/TypeScript-ESM-6366F1.svg" alt="TypeScript ESM" />
  <img src="https://img.shields.io/badge/i18n-EN%20%7C%20%ED%95%9C%EA%B5%AD%EC%96%B4-38BDF8.svg" alt="EN | 한국어" />
</p>

<p align="center">
  <a href="#quick-start-english">Quick Start</a> ·
  <a href="#빠른-시작-한국어--korean">한국어</a> ·
  <a href="#closed-loop-architecture">Architecture</a> ·
  <a href="#byoc-auth-guide-browser-first--guided-oauth">BYOC Auth</a> ·
  <a href="#supported-providers-tier-1--extensible">Providers</a> ·
  <a href="#jev-2-stage-semantic-qa--pi-integration-typesafejev-latest">Jev Semantic QA</a> ·
  <a href="#security--privacy-boundaries">Security</a>
</p>

---

## Why `crealoop`?

Most creator tools only show vanity dashboards after you publish. `crealoop` turns every post into a **calibrated experiment**:

> **Pre-publish demand hypothesis & `p10/p50/p90` prediction → Golden-window metric collection → Miss & outlier diagnosis → Markdown playbook & Second Brain memory → Pre-publish QA blocking repeated mistakes**

- **Zero-key friendly**: Run `crealoop demo` in 10 seconds with zero accounts, API keys, or network calls.
- **Browser-first auth**: Reuse your own logged-in browser session (`cdp`, `playwright`, `agbrowse`, `obscura`), guided OAuth 2.0 PKCE, or CSV/manual import.
- **2-Stage QA + Jev**: Fast deterministic gates (`G-DEMAND`, `G-ANTI`, `G-HOOK`) paired with optional calibrated semantic judgment via OpenRouter `~typesafe/jev-latest`.
- **Bilingual CLI & Memory**: Native English (`en`) and Korean (`ko`) UI, prompts, and Markdown memory mirrors.

---

## Closed-Loop Architecture

```mermaid
flowchart LR
    D["Stage 0 · Draft<br/>Preload memory + p10/p50/p90"] --> Q1["1st Gate · Deterministic<br/>G-DEMAND / G-ANTI / G-HOOK"]
    Q1 -->|FAIL| BLK["Blocked before publish"]
    Q1 -->|PASS / WARN| Q2["2nd Gate · Jev Semantic QA<br/>~typesafe/jev-latest (optional)"]
    Q2 -->|PASS / WARN| PUB["Publish Manually<br/>(Read-Only CLI)"]
    Q2 -->|FAIL| BLK
    PUB --> C["Stage 1 · Collect<br/>Browser / API / CSV + Score"]
    C -->|miss or win_outlier| R["Stage 2 · Review<br/>D5 Outliers + Redacted LLM + Rollback"]
    R --> M["Stage 3 · Second Brain Memory<br/>00_Dashboard.md + E2/E3 Lessons"]
    M --> D
```

---

## Quick Start (English)

**Requirements:** Node.js `>= 20`

### 1. Run the 10-second offline sandbox

```bash
# Run from npm or directly from GitHub
npx crealoop demo
npx github:DeclanJeon/crealoop demo

# Or clone locally and link the CLI binary
git clone https://github.com/DeclanJeon/crealoop.git
cd crealoop
npm install && npm run build && npm link
crealoop demo
```

Creates an isolated temporary workspace, demonstrates a `G-ANTI` pre-publish block, registers a valid prediction, collects a `miss` and `win_outlier`, runs a deterministic diagnosis, and generates `00_Dashboard.md` with zero credentials or network calls.

### 2. Initialize a workspace & launch the interactive TUI

```bash
# Interactive one-stop wizard (multi-platform, Jev QA, CDP scan + optional auth)
crealoop init --workspace . --lang en

# Or non-interactive multi-platform + Jev setup
npx crealoop init --workspace . --lang en --platforms youtube,x,threads --decision pi --non-interactive

# Launch the interactive menu directly
npx crealoop --workspace .
```

If `--workspace` is omitted, `crealoop` stores configuration and state in your OS user config directory (`$XDG_CONFIG_HOME/crealoop` / `~/.config/crealoop` on POSIX, `%APPDATA%\crealoop` on Windows).

---

## 빠른 시작 (한국어 / Korean)

**요구 사항:** Node.js `>= 20`

### 1. 인증 없이 10초 샌드박스 체험

```bash
# npm 또는 GitHub에서 바로 실행
npx crealoop demo --lang ko
npx github:DeclanJeon/crealoop demo --lang ko

# 또는 저장소를 클론한 뒤 로컬 빌드 및 링크로 실행
git clone https://github.com/DeclanJeon/crealoop.git
cd crealoop
npm install && npm run build && npm link
crealoop demo --lang ko
```

네트워크나 API 키 없이 임시 샌드박스에서 `G-ANTI` 사전 차단, `miss` / `win_outlier` 수집, 구조화된 원인 진단, `00_Dashboard.md` 생성까지 전체 폐루프를 즉시 체험할 수 있습니다.

### 2. 워크스페이스 초기화 및 대화형 메뉴 실행

```bash
# 원스톱 대화형 마법사로 초기화 (다중 플랫폼, Jev QA, CDP 포트 감지 및 즉시 인증)
crealoop init --workspace . --lang ko

# 또는 비대화형 플래그로 다중 플랫폼 및 Jev 설정
npx crealoop init --workspace . --lang ko --platforms youtube,x,threads --decision pi --non-interactive

# 대화형 TUI 메뉴 실행
npx crealoop --workspace . --lang ko
```

기존 상태 디렉터리를 가져오려면 `--import-state <path>` 옵션을 함께 사용하세요:

```bash
npx crealoop init --workspace . --import-state ./legacy-state
```

---

## Closed-Loop 4-Stage Workflow

| Stage | Command | Purpose |
| :--- | :--- | :--- |
| **Stage 0** | `crealoop draft` | Preload lane memory, enforce `G-DEMAND` / `G-ANTI` / `G-HOOK` (+ optional Jev semantic QA), and lock `p10/p50/p90` predictions. |
| **Stage 1** | `crealoop collect` | Collect metrics (browser/API/`--csv`/`--manual`), bind snapshots idempotently by window bucket, infer lanes, score calibration, and enqueue misses/outliers. |
| **Stage 2** | `crealoop review` | Compare misses & D5 outliers, dispatch redacted context to your configured LLM (or export/apply prompts manually), cross-check `E2`/`E3` rules with Jev, validate `ReviewOutput` JSON, and roll back on failure. |
| **Stage 3** | `crealoop memory` | Sync `00_Dashboard.md`, lane playbooks, weekly digests, and promoted `E2`/`E3` lessons to your Second Brain Markdown directory (`sync` / `show`). |
| **Ops** | `crealoop doctor` / `schedule` | Verify config, `0600` credentials, `stateCheck()`, pause flag, decision adapter, and install OS automation (`systemd`, `launchd`, `schtasks`, or `watch`). |

### Example Non-Interactive Run

```bash
# Stage 0: Lock a prediction before publishing
crealoop draft --workspace . --lane x-en \
  --hook "How we cut build latency by 42%" \
  --hypothesis "Concrete benchmarks earn builder likes" \
  --p10 15 --p50 40 --p90 85 --kill "impressions < 300"

# Stage 1: Import metrics via CSV or JSON
crealoop collect --workspace . --lane x-en --csv ./metrics.csv

# Stage 2: Preview the redacted LLM prompt without spending tokens
crealoop review --workspace . --dry-run-prompt

# Stage 3: Inspect the generated Second Brain dashboard
crealoop memory show --workspace .
```

---

## BYOC Auth Guide (Browser-First & Guided OAuth)

`crealoop` never ships shared developer API keys. You bring your own session or credentials:

### 1. Browser-First Zero-Key Auth (Recommended Default)

Log in once in a persistent browser profile (`cdp`, `playwright`, `agbrowse`, or `obscura`) so `crealoop` can read your own studio/analytics views with zero API keys (never collecting passwords or bypassing 2FA/CAPTCHA):

```bash
# Interactive target selection or automatic repair of expired sessions
crealoop auth --workspace .

# Connect a specific platform browser session
crealoop auth x --workspace .
crealoop auth threads --workspace .
crealoop auth instagram --workspace .
crealoop auth youtube --workspace .
```

When a collector marks a session as `auth_expired` in `queue/health.json`, running `crealoop auth` detects expired platforms and guides re-authentication cleanly.

### 2. Guided YouTube OAuth 2.0 (PKCE)

If you prefer official YouTube Data + Analytics API tokens without copying raw client secrets manually:

```bash
crealoop auth youtube --api --workspace .
```

Guided OAuth automatically:
1. Opens Google Cloud Console deep links for enabling YouTube Data API v3, YouTube Analytics API, and OAuth Desktop credentials.
2. Watches your Downloads directory for `client_secret_*.json` (supporting both `installed` and `web` formats).
3. Runs a loopback `http://127.0.0.1:<port>/callback` server with RFC 7636 PKCE (`S256`) and constant-time CSRF `state` verification.
4. Exchanges tokens, lists your YouTube channels (including Brand Accounts), pins `channel_id` in `config.json`, and saves tokens to `0600` `credentials.json`.

### 3. API Tokens & Env Var Indirection

```bash
# Store a token directly or reference an environment variable with env:
crealoop auth x --api --token env:X_BEARER_TOKEN --workspace .
crealoop auth threads --api --token env:THREADS_TOKEN --user-id 123456 --workspace .
```

### 4. Zero-Credential CSV / Manual Ingestion

Every provider works offline with `--csv <file>` or `--manual <json>` during `crealoop collect` or `crealoop provider test`.

---

## Supported Providers (Tier-1 & Extensible)

Run `crealoop provider list` to inspect all registered adapters, or `crealoop provider add <platform>` and `crealoop provider test <platform>` to configure a lane.

### Tier-1 Providers (`tier1` / `verified`)

| Platform | ID | Auth Modes | Default Window | Default Min Sample | Default KPI |
| :--- | :--- | :--- | :---: | :---: | :--- |
| **YouTube** | `youtube` | `browser`, `oauth2`, `manual`, `csv` | `24h` | `1000` (`300` views fallback) | `views` |
| **Instagram** | `instagram` | `browser`, `api_token`, `manual`, `csv` | `24h` | `300` | `reach` |
| **X (Twitter)** | `x` | `browser`, `api_token`, `oauth2`, `manual`, `csv` | `6h` | `300` | `likes` (`replies` on `kr`/`ko`) |
| **Threads** | `threads` | `browser`, `api_token`, `manual`, `csv` | `6h` | `300` | `replies` |

### Extensible Provider Slots (`extensible` / `skeleton`)

| Platform | ID | Auth Modes | Default Window | Default Min Sample | Default KPI |
| :--- | :--- | :--- | :---: | :---: | :--- |
| **TikTok** | `tiktok` | `manual`, `csv` | `24h` | `300` | `views` |
| **Reddit** | `reddit` | `manual`, `csv` | `24h` | `300` | `impressions` |
| **LinkedIn** | `linkedin` | `manual`, `csv` | `24h` | `300` | `impressions` |
| **Facebook** | `facebook` | `manual`, `csv` | `24h` | `300` | `reach` |
| **Custom** | `custom` | `manual`, `csv` | `24h` | `300` | `impressions` |

---

## LLM Modes (`none` / `cli` / `api`)

- **`mode: "none"` (Copy-Paste / Offline)**: Export a redacted prompt and apply a reviewed JSON file manually:
  ```bash
  crealoop review --workspace . --export-prompt ./review-prompt.md
  crealoop review --workspace . --apply ./review-output.json
  ```
- **`mode: "cli"` (Local Agent CLI)**: Auto-detects or targets `claude`, `codex`, `pi`, `gemini`, `opencode`, or a `custom_cmd` argv array via stdin/stdout (`shell: false`).
- **`mode: "api"` (BYOK REST)**: Supports `openai`, `anthropic`, `gemini`, and `openai-compatible` (e.g., Ollama, vLLM, LM Studio via `base_url`).

---

## Jev 2-Stage Semantic QA & Pi Integration (`~typesafe/jev-latest`)

### English

`crealoop` optionally pairs Stage 1 deterministic gates (`G-DEMAND`, `G-ANTI`, `G-HOOK`) with Stage 2 calibrated semantic classification via OpenRouter's Jev (`~typesafe/jev-latest` over `POST /api/v1/systemone`):

- **2-Stage Short-Circuit**: If Stage 1 deterministic QA already returns `FAIL` (or `decision.mode` is `"none"`), Stage 2 makes **0 API calls**.
- **Single-Call Batched Draft Judge**: Evaluates all locked anti-patterns (`ap_<index>`), multimodal `hook_aligned` (attaching `--thumbnail <path>` PNG/JPEG/WebP via `state-image-urls`, skipped on text-only drafts without media fields), and `demand_grounded` in one batched request with 3-band thresholds (`antiFail=0.75`, `antiWarn=0.45`, `hookPass=0.70`, `demandPass=0.70`). In `quick` mode, semantic `G-HOOK`/`G-DEMAND` verdicts are capped at `WARN`.
- **Graceful Degradation vs `--strict-judge`**: Falls back to Stage 1 deterministic results + `WARN` if Jev is unavailable or times out (30s default timeout), unless `--strict-judge` (or `decision.strict: true`) is enabled.
- **Stage 2 Review Cross-Check & Calibration**: `crealoop review` cross-checks `bottleneck` and `E2`/`E3` `rule_updates`, downgrading unsupported claims (`p < 0.45`) to `E1` before lesson promotion and logging probabilities to `calibration/decisions.jsonl`.
- **Two Auth Modes (`openrouter` | `pi`)**: Configure `decision` in `config.json` with `mode: "openrouter"` (`OPENROUTER_API_KEY` / `credentials.json`) or `mode: "pi"` (resolves `pi auth print-api-key --provider openrouter` with automatic `pi auth print-bearer-token --provider openrouter` fallback in memory with `shell: false`, never persisted to disk).
- **Reusable Pi Extension**: Copy [`integrations/pi/jev-verifier.ts`](./integrations/pi/jev-verifier.ts) to `~/.pi/agent/extensions/jev-verifier.ts` to expose the `jev_verify` tool and `/jev-check <claim>` slash command in every Pi session (`~typesafe/jev-latest` → `typesafe/jev-1.14` → `typesafe/jev-1.13` → authenticated `opencode/jev-1.13-free`).

```json
"decision": {
  "mode": "pi",
  "model": "~typesafe/jev-latest",
  "strict": false
}
```

```bash
crealoop draft --workspace . --lane yt-en \
  --hook "Benchmarking 4 local models" --title "4 Local Models Benchmarked" \
  --opening "We ran 4 local models on the same prompt" \
  --hypothesis "Builders engage with reproducible latency charts" \
  --p10 200 --p50 600 --p90 1500 --kill "views < 150" \
  --thumbnail ./thumb.png
```

### 한국어 (Korean)

`crealoop`은 1단계 결정론적 QA 게이트(`G-DEMAND`, `G-ANTI`, `G-HOOK`) 통과 후 OpenRouter Jev(`~typesafe/jev-latest`, `POST /api/v1/systemone`) 기반의 2단계 의미론적 판별 레이어를 선택적으로 연동할 수 있습니다:

- **2단계 단락(Short-Circuit)**: 1단계 결정론적 게이트에서 이미 `FAIL`이 발생하거나 `decision.mode`가 `"none"`이면 API를 **0회** 호출합니다.
- **단일 배치 초안 판정**: 잠긴 안티패턴(`ap_<index>`), `--thumbnail <path>` 이미지(PNG/JPEG/WebP, `state-image-urls`)를 포함한 `hook_aligned`(미디어 필드 없는 텍스트 초안은 생략), `demand_grounded`를 1회 요청으로 묶어 3구간 임계값(`PASS` / `WARN` / `FAIL`)으로 평가합니다. `quick` 모드에서는 `G-HOOK`/`G-DEMAND`가 `WARN`으로 제한됩니다.
- **안전한 폴백 및 `--strict-judge`**: 판별 모델이 일시적으로 불가하거나 타임아웃(기본 30초)이 나면 1단계 결과 + `WARN`으로 폴백하며, `--strict-judge`(또는 `decision.strict: true`) 지정 시에만 차단(`FAIL`)합니다.
- **회고 교차 검증 및 캘리브레이션 기록**: `crealoop review`에서 LLM 회고 결과의 `bottleneck`과 `E2`/`E3` 규칙 제안을 교차 검증해 근거가 부족한 규칙(`p < 0.45`)은 메모리 승격 전 `E1`으로 하향 조정하고 `calibration/decisions.jsonl`에 확률을 누적 기록합니다.
- **인증 모드 (`openrouter` | `pi`)**: `OPENROUTER_API_KEY`/`credentials.json`을 직접 쓰거나 `mode: "pi"`로 `pi auth print-api-key`(OAuth 시 `print-bearer-token` 자동 폴백, `shell: false`, 디스크 미저장 메모리 캐시)를 재사용합니다.
- **재사용 가능한 Pi 확장**: [`integrations/pi/jev-verifier.ts`](./integrations/pi/jev-verifier.ts)를 `~/.pi/agent/extensions/jev-verifier.ts`에 설치하면 모든 Pi 세션에서 `jev_verify` 도구와 `/jev-check <claim>` 명령을 바로 사용할 수 있습니다.

---

## OS Automation (`crealoop schedule`)

```bash
# Preview or install OS-native schedules (systemd on Linux, launchd on macOS, schtasks on Windows)
crealoop schedule install --workspace . --dry-run
crealoop schedule install --workspace .

# Check status or run foreground watch loop
crealoop schedule status --workspace .
crealoop schedule watch --workspace .
```

---

## Security & Privacy Boundaries

1. **Prompt Redaction (`redactText`)**: Every `CliLlmAdapter`, `ApiLlmAdapter`, `OpenRouterJevDecisionAdapter`, `--dry-run-prompt`, and `--export-prompt` pass scrubs API keys (`sk-`, `AIza`, `ya29.`, `ghp_`), `Bearer` tokens, email addresses, phone numbers, and POSIX/Windows user home paths (including JSON-escaped `C:\\Users\\...`) before any data leaves `crealoop`.
2. **Separated `0600` Credentials**: Tokens and API keys are stored exclusively in `credentials.json` with POSIX `0600` permissions (never in `config.json`), and support `env:VAR_NAME` references.
3. **Automatic `.gitignore` Protection**: `crealoop init` inside a Git repository appends `credentials.json`, `.crealoop/credentials.json`, and `browser-profile/` to `.gitignore`.
4. **Atomic State Lock & Rollback**: State mutations acquire an atomic `linkSync` lock, validate YAML/JSONL invariants via `stateCheck()`, snapshot files before `review`, and automatically roll back on invalid LLM output.
5. **Kill-Switch & Diagnostics**: Creating the `paused` file in the crealoop root pauses scheduled collection/reviews cleanly; `crealoop doctor` audits permissions, state integrity, and adapter readiness.

---

## Contributing & License

Contributions for new `ProviderAdapter` or `LlmAdapter` implementations are welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md).

Licensed under the [MIT License](./LICENSE).
