import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { readJsonl, readYamlFile } from '../core/state.js';
import { t } from '../i18n/index.js';
import type {
  AntiPatternEntry,
  HealthState,
  Locale,
  NormalizedPostSnapshot,
  PendingReviewItem,
  PlaybookRule,
  PredictionRecord
} from '../types.js';
import { promoteLessons } from './lesson-promoter.js';

export interface SyncMemoryOptions {
  memoryRoot: string;
  stateDir: string;
  lanes: string[];
  locale: Locale;
  postSyncCmd?: string[];
}

export interface SyncMemoryResult {
  filesWritten: string[];
  lessonsPromoted: number;
}

interface CalibrationSummary {
  total: number;
  hits: number;
  hitRateLabel: string;
}

const NOTES_HEADING_RE = /^##\s+(?:Notes|메모)\s*$/;
const H2_HEADING_RE = /^##\s+/;

/**
 * Extract an existing `## Notes` or `## 메모` section verbatim (up to the next H2 heading or EOF).
 * Returns `null` when no matching section exists.
 */
export function extractUserNotes(markdown: string): string | null {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const startIndex = lines.findIndex((line) => NOTES_HEADING_RE.test(line));
  if (startIndex === -1) {
    return null;
  }

  let endIndex = lines.length;
  for (let i = startIndex + 1; i < lines.length; i++) {
    if (H2_HEADING_RE.test(lines[i])) {
      endIndex = i;
      break;
    }
  }

  const sectionLines = lines.slice(startIndex, endIndex);
  while (sectionLines.length > 1 && sectionLines[sectionLines.length - 1].trim() === '') {
    sectionLines.pop();
  }
  return sectionLines.join('\n');
}

function readExistingNotes(filePath: string, locale: Locale): string {
  if (fs.existsSync(filePath)) {
    const existing = extractUserNotes(fs.readFileSync(filePath, 'utf8'));
    if (existing !== null) {
      return existing;
    }
  }
  return `## ${t(locale, 'dashboard.notes')}`;
}

function readHealthState(stateDir: string): HealthState {
  const healthPath = path.join(stateDir, 'queue', 'health.json');
  if (!fs.existsSync(healthPath)) {
    return {
      status: 'ok',
      consecutive_parser_failures: 0,
      updated_at: ''
    };
  }
  try {
    return JSON.parse(fs.readFileSync(healthPath, 'utf8')) as HealthState;
  } catch {
    return {
      status: 'parser_error',
      consecutive_parser_failures: 0,
      last_error: 'Invalid health.json',
      updated_at: ''
    };
  }
}

function computeCalibrationSummary(stateDir: string): CalibrationSummary {
  const csvPath = path.join(stateDir, 'calibration', 'predictions.csv');
  if (!fs.existsSync(csvPath)) {
    return { total: 0, hits: 0, hitRateLabel: 'N/A (0/0)' };
  }

  const lines = fs
    .readFileSync(csvPath, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  let total = 0;
  let hits = 0;
  for (let i = 0; i < lines.length; i++) {
    if (i === 0 && lines[i].startsWith('date,lane,')) {
      continue;
    }
    const cols = lines[i].split(',');
    if (cols.length < 8) {
      continue;
    }
    const inInterval = cols[7].trim().toLowerCase();
    if (inInterval !== 'true' && inInterval !== 'false') {
      continue;
    }
    total += 1;
    if (inInterval === 'true') {
      hits += 1;
    }
  }

  if (total === 0) {
    return { total: 0, hits: 0, hitRateLabel: 'N/A (0/0)' };
  }
  const pct = Math.round((hits / total) * 100);
  return { total, hits, hitRateLabel: `${pct}% (${hits}/${total})` };
}

function getIsoWeekLabel(date: Date = new Date()): string {
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((utc.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function renderDashboard(
  locale: Locale,
  health: HealthState,
  queueItems: PendingReviewItem[],
  calibration: CalibrationSummary,
  lanes: string[],
  notesBlock: string
): string {
  const pendingItems = queueItems.filter((item) => item.status === 'pending');
  const lines: string[] = [
    `# ${t(locale, 'dashboard.title')}`,
    '',
    `## ${t(locale, 'dashboard.health')}`,
    `- Status: \`${health.status}\``,
    `- Consecutive parser failures: ${health.consecutive_parser_failures}`
  ];
  if (health.last_error) {
    lines.push(`- Last error: ${health.last_error}`);
  }
  if (health.updated_at) {
    lines.push(`- Updated at: \`${health.updated_at}\``);
  }
  lines.push(`- Active lanes: ${lanes.length > 0 ? lanes.map((l) => `\`${l}\``).join(', ') : 'none'}`);

  lines.push('', `## ${t(locale, 'dashboard.queue')}`);
  lines.push(`- Pending: ${pendingItems.length} / Total: ${queueItems.length}`);
  for (const item of pendingItems) {
    lines.push(
      `- \`${item.id}\` [${item.lane}] (${item.reason}, ${item.window_bucket}): ${item.summary}`
    );
  }

  lines.push('', `## ${t(locale, 'dashboard.calibration')}`);
  lines.push(`- Hit rate: ${calibration.hitRateLabel}`);
  lines.push(`- Evaluated predictions: ${calibration.total}`);

  lines.push('', notesBlock, '');
  return lines.join('\n');
}

function formatRuleBullet(rule: PlaybookRule): string {
  const mech = rule.mechanism ? ` — ${rule.mechanism}` : '';
  return `- \`${rule.id}\` [${rule.evidence_grade}, ${rule.last_validated}]: ${rule.statement}${mech}`;
}

function renderPlaybook(
  locale: Locale,
  lane: string,
  rules: PlaybookRule[],
  antiPatterns: AntiPatternEntry[],
  notesBlock: string
): string {
  const verified = rules.filter((r) => r.status === 'verified');
  const candidates = rules.filter((r) => r.status === 'candidate');

  const lines: string[] = [
    `# ${t(locale, 'playbook.title')} — ${lane}`,
    '',
    `## ${t(locale, 'playbook.verified_rules')}`
  ];
  if (verified.length === 0) {
    lines.push('- _None_');
  } else {
    for (const rule of verified) {
      lines.push(formatRuleBullet(rule));
    }
  }

  lines.push('', `## ${t(locale, 'playbook.candidate_rules')}`);
  if (candidates.length === 0) {
    lines.push('- _None_');
  } else {
    for (const rule of candidates) {
      lines.push(formatRuleBullet(rule));
    }
  }

  lines.push('', `## ${t(locale, 'playbook.anti_patterns')}`);
  if (antiPatterns.length === 0) {
    lines.push('- _None_');
  } else {
    for (const ap of antiPatterns) {
      lines.push(
        `- \`${ap.id}\` [${ap.status}, count=${ap.count}, ${ap.last_validated}]: ${ap.statement}`
      );
    }
  }

  lines.push('', notesBlock, '');
  return lines.join('\n');
}

function renderWeeklyDigest(
  locale: Locale,
  weekLabel: string,
  lane: string,
  posts: NormalizedPostSnapshot[],
  predictions: PredictionRecord[],
  rules: PlaybookRule[],
  antiPatterns: AntiPatternEntry[],
  notesBlock: string
): string {
  const verifiedCount = rules.filter((r) => r.status === 'verified').length;
  const lockedAntiCount = antiPatterns.filter((a) => a.status === 'locked').length;
  const activePreds = predictions.filter((p) => p.status === 'active').length;

  const lines: string[] = [
    `# ${t(locale, 'weekly.title')} — ${weekLabel} (${lane})`,
    '',
    `- Snapshots recorded: ${posts.length}`,
    `- Predictions logged: ${predictions.length} (active: ${activePreds})`,
    `- Verified rules: ${verifiedCount}`,
    `- Locked anti-patterns: ${lockedAntiCount}`,
    '',
    notesBlock,
    ''
  ];
  return lines.join('\n');
}

function writePreservingDir(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

/**
 * Mirror crealoop state into `<memoryRoot>/02_Areas/01_SNS-Growth/` in pure JS/TS,
 * preserving existing `## Notes` or `## 메모` sections verbatim, promoting E2+/locked
 * lessons to `03_Resources/lessons/`, and running an optional `postSyncCmd` hook.
 */
export function syncMemoryMirror(opts: SyncMemoryOptions): SyncMemoryResult {
  const { memoryRoot, stateDir, lanes, locale, postSyncCmd } = opts;
  const growthDir = path.join(memoryRoot, '02_Areas', '01_SNS-Growth');
  const weeklyDir = path.join(growthDir, '02_Weekly');
  fs.mkdirSync(weeklyDir, { recursive: true });

  const filesWritten: string[] = [];
  const health = readHealthState(stateDir);
  const queueItems = readJsonl<PendingReviewItem>(path.join(stateDir, 'queue', 'pending-review.jsonl'));
  const calibration = computeCalibrationSummary(stateDir);

  const dashPath = path.join(growthDir, '00_Dashboard.md');
  const dashNotes = readExistingNotes(dashPath, locale);
  writePreservingDir(
    dashPath,
    renderDashboard(locale, health, queueItems, calibration, lanes, dashNotes)
  );
  filesWritten.push(dashPath);

  const allRules: PlaybookRule[] = [];
  const allAntiPatterns: AntiPatternEntry[] = [];
  const weekLabel = getIsoWeekLabel();

  for (const lane of lanes) {
    const rulesDoc = readYamlFile<{ rules?: PlaybookRule[] }>(
      path.join(stateDir, 'playbook', lane, 'rules.yaml'),
      { rules: [] }
    );
    const antiDoc = readYamlFile<{ anti_patterns?: AntiPatternEntry[] }>(
      path.join(stateDir, 'playbook', lane, 'anti-patterns.yaml'),
      { anti_patterns: [] }
    );
    const rules = Array.isArray(rulesDoc.rules) ? rulesDoc.rules : [];
    const antiPatterns = Array.isArray(antiDoc.anti_patterns) ? antiDoc.anti_patterns : [];

    allRules.push(...rules);
    allAntiPatterns.push(...antiPatterns);

    const playbookPath = path.join(growthDir, `01_Playbook-${lane}.md`);
    const playbookNotes = readExistingNotes(playbookPath, locale);
    writePreservingDir(
      playbookPath,
      renderPlaybook(locale, lane, rules, antiPatterns, playbookNotes)
    );
    filesWritten.push(playbookPath);

    const posts = readJsonl<NormalizedPostSnapshot>(path.join(stateDir, 'ledger', lane, 'posts.jsonl'));
    const predictions = readJsonl<PredictionRecord>(
      path.join(stateDir, 'ledger', lane, 'predictions.jsonl')
    );

    const weeklyPath = path.join(weeklyDir, `${weekLabel}-${lane}.md`);
    const weeklyNotes = readExistingNotes(weeklyPath, locale);
    writePreservingDir(
      weeklyPath,
      renderWeeklyDigest(
        locale,
        weekLabel,
        lane,
        posts,
        predictions,
        rules,
        antiPatterns,
        weeklyNotes
      )
    );
    filesWritten.push(weeklyPath);
  }

  const lessonsPromoted = promoteLessons(memoryRoot, allRules, allAntiPatterns);

  if (postSyncCmd && postSyncCmd.length > 0) {
    execFileSync(postSyncCmd[0], postSyncCmd.slice(1), { stdio: 'pipe' });
  }

  return { filesWritten, lessonsPromoted };
}
