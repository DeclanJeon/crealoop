/** Supported CLI and memory mirror locales. */
export type Locale = 'en' | 'ko';

/** Fully supported Tier-1 platforms. */
export type Tier1PlatformId = 'youtube' | 'instagram' | 'x' | 'threads';

/** Extensible provider slots supported via built-in manual/CSV or custom adapters. */
export type ExtensiblePlatformId = 'tiktok' | 'reddit' | 'linkedin' | 'facebook' | 'custom';

/** All recognized platform identifiers. */
export type PlatformId = Tier1PlatformId | ExtensiblePlatformId;

/** Supported browser automation drivers. */
export type BrowserDriverKind = 'auto' | 'cdp' | 'playwright' | 'agbrowse' | 'obscura';

/** LLM execution modes and REST provider kinds. */
export type LlmProviderKind =
  | 'none'
  | 'cli'
  | 'api'
  | 'openai'
  | 'anthropic'
  | 'gemini'
  | 'openai-compatible';

/** Configuration for a single content lane (e.g. yt-en-main, x-ko-main). */
export interface LaneConfig {
  platform: PlatformId;
  channel_id?: string;
  handle?: string;
  kpi?: string;
  golden_window_hours?: number;
  min_sample?: number;
  language?: string;
  enabled?: boolean;
}

/** LLM configuration within a crealoop profile. */
export interface ProfileLlmConfig {
  mode: 'none' | 'cli' | 'api';
  provider?: LlmProviderKind | string;
  cli_tool?: string;
  custom_cmd?: string[];
  model?: string;
  base_url?: string;
}

/** Decision classifier execution mode for 2-stage semantic QA and review cross-check. */
export type DecisionMode = 'none' | 'openrouter' | 'pi';

/** Probability thresholds for 3-band semantic QA gates (PASS / WARN / FAIL). */
export interface DecisionThresholds {
  antiFail?: number;
  antiWarn?: number;
  hookPass?: number;
  hookWarn?: number;
  demandPass?: number;
  demandWarn?: number;
}

/** Decision classifier configuration within a crealoop profile. */
export interface ProfileDecisionConfig {
  mode: DecisionMode;
  model?: string;
  base_url?: string;
  thresholds?: DecisionThresholds;
  strict?: boolean;
}

/** Per-profile configuration stored in config.json. */
export interface ProfileConfig {
  lanes: Record<string, LaneConfig>;
  memory_root: string;
  state_dir?: string;
  browser_driver?: BrowserDriverKind;
  cdp_port?: number;
  post_sync_cmd?: string[];
  max_reviews_per_run?: number;
  review_mode?: 'queue-only' | 'auto';
  llm: ProfileLlmConfig;
  decision?: ProfileDecisionConfig;
}

/** Root crealoop configuration file (config.json). */
export interface CrealoopConfig {
  locale: Locale;
  active_profile: string;
  profiles: Record<string, ProfileConfig>;
}

/** Secret credentials stored separately from config.json with POSIX 0600 permissions. */
export interface CrealoopCredentials {
  llm?: {
    openai_api_key?: string;
    anthropic_api_key?: string;
    gemini_api_key?: string;
    openai_compatible_api_key?: string;
    [key: string]: string | undefined;
  };
  decision?: {
    openrouter_api_key?: string;
    [key: string]: string | undefined;
  };
  youtube?: {
    client_id?: string;
    client_secret?: string;
    access_token?: string;
    refresh_token?: string;
    expires_at?: string;
    channel_id?: string;
  };
  instagram?: {
    access_token?: string;
    expires_at?: string;
    user_id?: string;
  };
  x?: {
    bearer_token?: string;
    oauth_token?: string;
    oauth_secret?: string;
  };
  threads?: {
    access_token?: string;
    expires_at?: string;
    user_id?: string;
  };
  providers?: Record<string, Record<string, string | undefined>>;
}

/** Single timed metric observation for a post. */
export interface PostSnapshotMetrics {
  at: string;
  window_bucket: string;
  impressions: number;
  likes: number;
  replies: number;
  reposts: number;
  saves?: number;
  ctr?: number;
  avg_view_pct?: number;
  avg_view_duration?: number;
  detail_expands?: number;
  profile_visits?: number;
  quotes?: number;
  subs_gained?: number;
  reach?: number;
  views?: number;
  kpi: {
    name: string;
    value: number;
  };
}

/** Normalized post snapshot stored in ledger/<lane>/posts.jsonl. */
export interface NormalizedPostSnapshot {
  id: string;
  lane: string;
  platform: PlatformId;
  url: string;
  posted_at: string;
  format: string;
  hook_text: string;
  lane_inferred?: boolean;
  unpredicted?: boolean;
  evidence_status?: 'verified' | 'skeleton';
  snapshot: PostSnapshotMetrics;
}

/** Recorded outcome of an evaluated prediction. */
export interface PredictionResult {
  actual: number;
  error: number;
  in_interval: boolean;
  recorded_at: string;
}

/** Pre-publish prediction record stored in ledger/<lane>/predictions.jsonl. */
export interface PredictionRecord {
  id: string;
  post_id: string | null;
  draft_id?: string;
  lane?: string;
  status: 'active' | 'expired' | 'canceled';
  made_at: string;
  hook_text: string;
  hypothesis?: string;
  title?: string;
  thumbnail_text?: string;
  opening_3s?: string;
  duration_sec?: number;
  kpi: string;
  p10: number;
  p50: number;
  p90: number;
  confidence: 'low' | 'medium' | 'high' | string;
  kill_condition: string;
  observe_at: string;
  result?: PredictionResult;
}

/** Pending or processed review queue entry in queue/pending-review.jsonl. */
export interface PendingReviewItem {
  id: string;
  lane: string;
  post_id: string;
  reason: 'miss' | 'win_outlier' | 'weekly_meta';
  status: 'pending' | 'done' | 'failed';
  created_at: string;
  window_bucket: string;
  summary: string;
  error?: string;
}

/** Operational health statuses for queue/health.json. */
export type HealthStatus =
  | 'ok'
  | 'cdp_offline'
  | 'auth_expired'
  | 'lock_timeout'
  | 'parser_error'
  | 'circuit_breaker_tripped'
  | 'review_failed';

/** Collector and review health state persisted in queue/health.json. */
export interface HealthState {
  status: HealthStatus;
  consecutive_parser_failures: number;
  last_error?: string;
  affected_platforms?: PlatformId[];
  updated_at: string;
}

/** Evidence grade progression from single observation (E0) to cross-context verified (E3). */
export type EvidenceGrade = 'E0' | 'E1' | 'E2' | 'E3';

/** Playbook rule entry stored in playbook/<lane>/rules.yaml. */
export interface PlaybookRule {
  id: string;
  statement: string;
  mechanism: string;
  lane: string;
  status: 'candidate' | 'verified' | 'retired' | string;
  evidence_grade: EvidenceGrade;
  count?: number;
  last_validated: string;
}

/** Anti-pattern recurrence guard entry stored in playbook/<lane>/anti-patterns.yaml. */
export interface AntiPatternEntry {
  id: string;
  statement: string;
  status: 'candidate' | 'locked';
  count: number;
  last_validated: string;
  keywords?: string[];
  pattern?: string;
}

/** Deterministic pre-publish QA gate result. */
export interface QaResult {
  gate: 'G-DEMAND' | 'G-ANTI' | 'G-HOOK';
  status: 'PASS' | 'WARN' | 'FAIL';
  reasons: string[];
  matchedIds?: string[];
}

/** Playbook rule mutation patch proposed by a review cycle. */
export interface RuleUpdatePatch {
  id?: string;
  action: 'add' | 'update' | 'promote' | 'compost';
  statement: string;
  mechanism?: string;
  evidence_grade?: EvidenceGrade;
  status?: string;
}

/** Anti-pattern mutation patch proposed by a review cycle. */
export interface AntiPatternUpdatePatch {
  id?: string;
  action: 'add' | 'increment' | 'lock';
  statement: string;
  keywords?: string[];
  pattern?: string;
}

/** Proposal patch emitted for E3 cross-context rules. */
export interface E3Proposal {
  title: string;
  summary: string;
  diff: string;
}

/** Single structured JSON contract returned by all LLM adapters and --apply payloads. */
export interface ReviewOutput {
  bottleneck: 'Distribution' | 'Stop' | 'Dwell' | 'Amplify' | string;
  peak_moment: string;
  deltas: string[];
  rule_updates: RuleUpdatePatch[];
  anti_pattern_updates: AntiPatternUpdatePatch[];
  ab_drafts: string[];
  new_predictions: Partial<PredictionRecord>[];
  five_line_log: string;
  e3_proposals?: E3Proposal[];
}

/** Supported authentication modes declared by a ProviderAdapter. */
export type ProviderAuthMode = 'browser' | 'oauth2' | 'api_token' | 'manual' | 'csv';

/** Context passed into ProviderAdapter methods. */
export interface ProviderContext {
  lane: string;
  laneConfig: LaneConfig;
  credentials: CrealoopCredentials;
  driver?: unknown;
  activeDrafts?: PredictionRecord[];
  csvPath?: string;
  manualInput?: Partial<NormalizedPostSnapshot>[];
  query?: string;
  maxResults?: number;
}

/** Result returned by ProviderAdapter.collectOwnPosts(). */
export interface ProviderCollectResult {
  status: 'ok' | 'auth_expired' | 'cdp_offline' | 'parser_error';
  posts: NormalizedPostSnapshot[];
  error?: string;
}

/** Observed outlier post used for D5 review comparison. */
export interface OutlierPost {
  id: string;
  url?: string;
  text?: string;
  title?: string;
  posted_at: string;
  metric_value?: number;
  metric_name?: string;
  [key: string]: unknown;
}

/** Media-agnostic platform provider contract. */
export interface ProviderAdapter {
  id: PlatformId;
  tier: 'tier1' | 'extensible';
  authModes: ProviderAuthMode[];
  defaultWindowHours: number;
  defaultMinSample: number;
  verifyAuth(ctx: ProviderContext): Promise<{ ok: boolean; reason?: string; channelId?: string }>;
  collectOwnPosts(ctx: ProviderContext): Promise<ProviderCollectResult>;
  fetchOutliers(ctx: ProviderContext): Promise<OutlierPost[]>;
}

/** Context passed into LlmAdapter methods. */
export interface LlmContext {
  config: CrealoopConfig;
  credentials: CrealoopCredentials;
  locale: Locale;
  cwd?: string;
}

/** Unified LLM adapter contract for CLI runners and REST APIs. */
export interface LlmAdapter {
  id: string;
  kind: 'cli' | 'api';
  isAvailable(ctx: LlmContext): Promise<boolean>;
  complete(prompt: string, ctx: LlmContext): Promise<string>;
}

/** Boolean classification question mapped to System One wire type `noul`. */
export interface BoolQuestion {
  type: 'bool';
  instructions: string;
  criteria: {
    true: string;
    false: string;
  };
}

/** Multi-way categorical classification question. */
export interface ChoiceQuestion {
  type: 'choice';
  instructions: string;
  criteria: Record<string, string>;
}

/** Structured decision question accepted by a DecisionAdapter. */
export type DecisionQuestion = BoolQuestion | ChoiceQuestion;

/** Calibrated probability answer for a `BoolQuestion`. */
export interface BoolDecisionAnswer {
  type: 'bool';
  probability: number;
}

/** Calibrated probability distribution answer for a `ChoiceQuestion`. */
export interface ChoiceDecisionAnswer {
  type: 'choice';
  choice: string;
  probabilities: Record<string, number>;
  confidence: number;
}

/** Answer returned by a DecisionAdapter for a single question. */
export type DecisionAnswer = BoolDecisionAnswer | ChoiceDecisionAnswer;

/** Base64 image input attached to a decision classification request. */
export interface DecisionImageInput {
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | string;
  data: string;
}

/** Structured classification output returned by `DecisionAdapter.classify()`. */
export interface DecisionClassifyResult {
  model: string;
  provider?: string;
  responseId?: string;
  answers: Record<string, DecisionAnswer>;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    cost?: number;
  };
}

/** Structured state, questions, and optional images passed to `DecisionAdapter.classify()`. */
export interface DecisionContext {
  state: Record<string, unknown>;
  questions: Record<string, DecisionQuestion>;
  images?: DecisionImageInput[];
}

/** Contract for calibrated classifier adapters (e.g. OpenRouter Jev). */
export interface DecisionAdapter {
  readonly id: string;
  readonly mode: DecisionMode;
  readonly model: string;
  isAvailable(): Promise<boolean>;
  classify(context: DecisionContext, opts?: { signal?: AbortSignal }): Promise<DecisionClassifyResult>;
}

/** Logged decision calibration event persisted to `calibration/decisions.jsonl`. */
export interface DecisionCalibrationRecord {
  at: string;
  stage: 'draft' | 'review' | string;
  lane?: string;
  model: string;
  question_id: string;
  question_type: 'bool' | 'choice';
  probability?: number;
  choice?: string;
  probabilities?: Record<string, number>;
  confidence?: number;
  status?: 'PASS' | 'WARN' | 'FAIL' | string;
  target_id?: string;
  cost?: number;
}
