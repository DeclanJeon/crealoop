import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import type {
  AntiPatternEntry,
  HealthState,
  NormalizedPostSnapshot,
  PendingReviewItem,
  PlaybookRule,
  PredictionRecord
} from '../types.js';

export const PREDICTIONS_CSV_HEADER = 'date,lane,kpi,p10,p50,p90,actual,in_interval,bias_dir';
const ORPHAN_PREDICTION_AGE_MS = 48 * 60 * 60 * 1000;

/** Structured result returned by `stateCheck()`. */
export interface StateCheckResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function ensureEmptyFileIfMissing(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, '', 'utf8');
  }
}

/** Initialize the crealoop state directory layout for the configured lanes without clobbering existing files. */
export function initStateDir(stateDir: string, lanes: string[]): void {
  for (const sub of ['ledger', 'queue', 'playbook', 'calibration', 'proposals']) {
    fs.mkdirSync(path.join(stateDir, sub), { recursive: true });
  }

  ensureEmptyFileIfMissing(path.join(stateDir, 'queue', 'pending-review.jsonl'));

  const healthPath = path.join(stateDir, 'queue', 'health.json');
  if (!fs.existsSync(healthPath)) {
    const initialHealth: HealthState = {
      status: 'ok',
      consecutive_parser_failures: 0,
      updated_at: new Date().toISOString()
    };
    fs.writeFileSync(healthPath, `${JSON.stringify(initialHealth, null, 2)}\n`, 'utf8');
  }

  const csvPath = path.join(stateDir, 'calibration', 'predictions.csv');
  if (!fs.existsSync(csvPath)) {
    fs.writeFileSync(csvPath, `${PREDICTIONS_CSV_HEADER}\n`, 'utf8');
  }

  for (const lane of lanes) {
    ensureEmptyFileIfMissing(path.join(stateDir, 'ledger', lane, 'posts.jsonl'));
    ensureEmptyFileIfMissing(path.join(stateDir, 'ledger', lane, 'predictions.jsonl'));

    const rulesPath = path.join(stateDir, 'playbook', lane, 'rules.yaml');
    if (!fs.existsSync(rulesPath)) {
      writeYamlFile<{ rules: PlaybookRule[] }>(rulesPath, { rules: [] });
    }

    const antiPath = path.join(stateDir, 'playbook', lane, 'anti-patterns.yaml');
    if (!fs.existsSync(antiPath)) {
      writeYamlFile<{ anti_patterns: AntiPatternEntry[] }>(antiPath, { anti_patterns: [] });
    }

    const compostPath = path.join(stateDir, 'playbook', lane, 'compost.yaml');
    if (!fs.existsSync(compostPath)) {
      writeYamlFile<{ compost: unknown[] }>(compostPath, { compost: [] });
    }
  }
}

/** Read and parse a JSONL file into typed records; returns `[]` if the file does not exist. */
export function readJsonl<T>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) {
    return [];
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  const records: T[] = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    try {
      records.push(JSON.parse(trimmed) as T);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Invalid JSONL at ${filePath} line ${i + 1}: ${msg}`);
    }
  }
  return records;
}

/** Append a single record as a JSON line, creating parent directories and ensuring a leading newline if needed. */
export function appendJsonl<T>(filePath: string, record: T): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let prefix = '';
  if (fs.existsSync(filePath)) {
    const stat = fs.statSync(filePath);
    if (stat.size > 0) {
      const fd = fs.openSync(filePath, 'r');
      try {
        const buf = Buffer.alloc(1);
        fs.readSync(fd, buf, 0, 1, stat.size - 1);
        if (buf[0] !== 0x0a) {
          prefix = '\n';
        }
      } finally {
        fs.closeSync(fd);
      }
    }
  }
  fs.appendFileSync(filePath, `${prefix}${JSON.stringify(record)}\n`, 'utf8');
}

/** Overwrite a JSONL file atomically-by-content with an array of records. */
export function writeJsonl<T>(filePath: string, records: T[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const body = records.length > 0 ? `${records.map((r) => JSON.stringify(r)).join('\n')}\n` : '';
  fs.writeFileSync(filePath, body, 'utf8');
}

/** Read and parse a YAML file, returning `fallback` when the file is missing or empty. */
export function readYamlFile<T>(filePath: string, fallback: T): T {
  if (!fs.existsSync(filePath)) {
    return fallback;
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  if (!raw.trim()) {
    return fallback;
  }
  const parsed = YAML.parse(raw) as T | null | undefined;
  return parsed === null || parsed === undefined ? fallback : parsed;
}

/** Serialize and write data as YAML, creating parent directories as needed. */
export function writeYamlFile<T>(filePath: string, data: T): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, YAML.stringify(data), 'utf8');
}

/**
 * Append a normalized post snapshot to `ledger/<lane>/posts.jsonl` only if no existing
 * entry shares the `(lane, id, snapshot.window_bucket)` key.
 */
export function appendPostIdempotent(
  stateDir: string,
  lane: string,
  post: NormalizedPostSnapshot
): boolean {
  const postsPath = path.join(stateDir, 'ledger', lane, 'posts.jsonl');
  const existing = readJsonl<NormalizedPostSnapshot>(postsPath);
  const windowBucket = post.snapshot.window_bucket;
  const duplicate = existing.some(
    (entry) =>
      (entry.lane ?? lane) === lane &&
      entry.id === post.id &&
      entry.snapshot?.window_bucket === windowBucket
  );
  if (duplicate) {
    return false;
  }
  appendJsonl(postsPath, post);
  return true;
}

function validateJsonlFile(
  filePath: string,
  relLabel: string,
  errors: string[],
  validateLine?: (record: Record<string, unknown>, lineNum: number) => void
): void {
  if (!fs.existsSync(filePath)) {
    errors.push(`Missing required file: ${relLabel}`);
    return;
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${relLabel} line ${i + 1}: invalid JSON (${msg})`);
        continue;
      }
      if (!isPlainObject(parsed)) {
        errors.push(`${relLabel} line ${i + 1}: expected JSON object`);
        continue;
      }
      if (validateLine) {
        validateLine(parsed, i + 1);
      }
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    errors.push(`Failed to read ${relLabel}: ${msg}`);
  }
}

function validateYamlSyntaxAndArray(
  filePath: string,
  relLabel: string,
  requiredArrayKey: string,
  required: boolean,
  errors: string[]
): void {
  if (!fs.existsSync(filePath)) {
    if (required) {
      errors.push(`Missing required file: ${relLabel}`);
    }
    return;
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = YAML.parse(raw) as unknown;
    if (!isPlainObject(parsed) || !Array.isArray(parsed[requiredArrayKey])) {
      errors.push(`${relLabel}: expected YAML object with "${requiredArrayKey}" array`);
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    errors.push(`${relLabel}: invalid YAML (${msg})`);
  }
}

function validateHealthJson(filePath: string, errors: string[]): void {
  const relLabel = 'queue/health.json';
  if (!fs.existsSync(filePath)) {
    errors.push(`Missing required file: ${relLabel}`);
    return;
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (
      !isPlainObject(parsed) ||
      typeof parsed.status !== 'string' ||
      typeof parsed.consecutive_parser_failures !== 'number' ||
      typeof parsed.updated_at !== 'string'
    ) {
      errors.push(`${relLabel}: missing required HealthState fields (status, consecutive_parser_failures, updated_at)`);
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    errors.push(`${relLabel}: invalid JSON (${msg})`);
  }
}

function validatePredictionsCsv(filePath: string, errors: string[]): void {
  const relLabel = 'calibration/predictions.csv';
  if (!fs.existsSync(filePath)) {
    errors.push(`Missing required file: ${relLabel}`);
    return;
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
    if (lines.length === 0) {
      errors.push(`${relLabel}: file is empty; expected header "${PREDICTIONS_CSV_HEADER}"`);
      return;
    }
    if (lines[0].trim() !== PREDICTIONS_CSV_HEADER) {
      errors.push(`${relLabel}: invalid header "${lines[0].trim()}"; expected "${PREDICTIONS_CSV_HEADER}"`);
      return;
    }
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].split(',').length !== 9) {
        errors.push(`${relLabel} line ${i + 1}: expected 9 comma-separated columns`);
      }
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    errors.push(`Failed to read ${relLabel}: ${msg}`);
  }
}

function validateQuantiles(
  pred: Partial<PredictionRecord>,
  relLabel: string,
  lineNum: number,
  label: string,
  errors: string[]
): void {
  if (
    typeof pred.p10 !== 'number' ||
    typeof pred.p50 !== 'number' ||
    typeof pred.p90 !== 'number' ||
    !Number.isFinite(pred.p10) ||
    !Number.isFinite(pred.p50) ||
    !Number.isFinite(pred.p90) ||
    !(pred.p10 <= pred.p50 && pred.p50 <= pred.p90)
  ) {
    errors.push(`${relLabel} line ${lineNum} (${pred.id}): ${label} violates p10 <= p50 <= p90`);
  }
}

function validatePredictionRecord(
  record: Record<string, unknown>,
  relLabel: string,
  lineNum: number,
  nowMs: number,
  errors: string[],
  warnings: string[]
): void {
  const pred = record as Partial<PredictionRecord>;
  if (typeof pred.id !== 'string') {
    errors.push(`${relLabel} line ${lineNum}: missing required id`);
    return;
  }
  if (pred.status === undefined) {
    warnings.push(`${relLabel} line ${lineNum} (${pred.id}): legacy prediction missing status`);
    validateQuantiles(pred, relLabel, lineNum, 'legacy prediction', errors);
    return;
  }
  if (typeof pred.status !== 'string') {
    errors.push(`${relLabel} line ${lineNum} (${pred.id}): invalid status type (expected string)`);
    return;
  }
  if (pred.status !== 'active') {
    // Expired and canceled predictions are ignored for active quantile & orphan checks.
    return;
  }
  validateQuantiles(pred, relLabel, lineNum, 'active prediction', errors);

  const madeAtMs = typeof pred.made_at === 'string' ? Date.parse(pred.made_at) : Number.NaN;
  if (Number.isNaN(madeAtMs)) {
    errors.push(`${relLabel} line ${lineNum} (${pred.id}): active prediction has invalid made_at timestamp`);
    return;
  }

  const isUnbound = pred.post_id === null || pred.post_id === undefined || pred.post_id === '';
  if (isUnbound && nowMs - madeAtMs > ORPHAN_PREDICTION_AGE_MS) {
    errors.push(`${relLabel} line ${lineNum} (${pred.id}): orphan active prediction older than 48h`);
  }
}

/**
 * Validate state directory integrity without throwing:
 * checks JSONL line-by-line, YAML syntax, `p10 <= p50 <= p90` on active predictions,
 * orphan `active` predictions older than 48h (ignoring `expired`/`canceled`),
 * `health.json`, and `calibration/predictions.csv` header.
 */
export function stateCheck(
  stateDir: string,
  lanes: string[],
  nowMs: number = Date.now()
): StateCheckResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  try {
    if (!fs.existsSync(stateDir) || !fs.statSync(stateDir).isDirectory()) {
      return { ok: false, errors: [`State directory does not exist: ${stateDir}`], warnings };
    }

    validateJsonlFile(
      path.join(stateDir, 'queue', 'pending-review.jsonl'),
      'queue/pending-review.jsonl',
      errors,
      (record, lineNum) => {
        const item = record as Partial<PendingReviewItem>;
        if (typeof item.id !== 'string' || typeof item.lane !== 'string' || typeof item.status !== 'string') {
          errors.push(`queue/pending-review.jsonl line ${lineNum}: missing required id, lane, or status`);
        }
      }
    );

    validateHealthJson(path.join(stateDir, 'queue', 'health.json'), errors);
    validatePredictionsCsv(path.join(stateDir, 'calibration', 'predictions.csv'), errors);

    for (const lane of lanes) {
      const postsRel = `ledger/${lane}/posts.jsonl`;
      validateJsonlFile(path.join(stateDir, postsRel), postsRel, errors, (record, lineNum) => {
        const post = record as Partial<NormalizedPostSnapshot>;
        if (typeof post.id !== 'string' || !isPlainObject(post.snapshot)) {
          errors.push(`${postsRel} line ${lineNum}: missing required id or snapshot object`);
        }
      });

      const predsRel = `ledger/${lane}/predictions.jsonl`;
      validateJsonlFile(path.join(stateDir, predsRel), predsRel, errors, (record, lineNum) => {
        validatePredictionRecord(record, predsRel, lineNum, nowMs, errors, warnings);
      });

      validateYamlSyntaxAndArray(
        path.join(stateDir, 'playbook', lane, 'rules.yaml'),
        `playbook/${lane}/rules.yaml`,
        'rules',
        true,
        errors
      );
      validateYamlSyntaxAndArray(
        path.join(stateDir, 'playbook', lane, 'anti-patterns.yaml'),
        `playbook/${lane}/anti-patterns.yaml`,
        'anti_patterns',
        true,
        errors
      );
      validateYamlSyntaxAndArray(
        path.join(stateDir, 'playbook', lane, 'compost.yaml'),
        `playbook/${lane}/compost.yaml`,
        'compost',
        false,
        errors
      );
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    errors.push(`Unexpected stateCheck error: ${msg}`);
  }

  return { ok: errors.length === 0, errors, warnings };
}
