import fs from 'node:fs';
import path from 'node:path';
import type { AntiPatternEntry, PlaybookRule } from '../types.js';

function normalizeValidationDate(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim();
  const isoDate = /^\d{4}-\d{2}-\d{2}/.exec(trimmed);
  if (isoDate) {
    return isoDate[0];
  }
  const sanitized = trimmed.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return sanitized || 'undated';
}

function slugifyLesson(id: string, statement: string): string {
  const cleanId = id
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  const cleanStmt = statement
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');

  const parts = [cleanId, cleanStmt].filter((part) => part.length > 0);
  return parts.length > 0 ? parts.join('-') : 'lesson';
}

function formatRuleLesson(rule: PlaybookRule): string {
  const lines = [
    `# [Rule] ${rule.statement}`,
    '',
    `- **ID:** \`${rule.id}\``,
    `- **Kind:** Playbook Rule`,
    `- **Lane:** \`${rule.lane}\``,
    `- **Status:** \`${rule.status}\``,
    `- **Evidence Grade:** \`${rule.evidence_grade}\``,
    `- **Last Validated:** \`${rule.last_validated}\``,
    '',
    '## Mechanism',
    rule.mechanism || '_None recorded._',
    ''
  ];
  return lines.join('\n');
}

function formatAntiPatternLesson(entry: AntiPatternEntry): string {
  const lines = [
    `# [Anti-Pattern] ${entry.statement}`,
    '',
    `- **ID:** \`${entry.id}\``,
    `- **Kind:** Anti-Pattern`,
    `- **Status:** \`${entry.status}\``,
    `- **Count:** ${entry.count}`,
    `- **Last Validated:** \`${entry.last_validated}\``
  ];
  if (entry.keywords && entry.keywords.length > 0) {
    lines.push(`- **Keywords:** ${entry.keywords.map((kw) => `\`${kw}\``).join(', ')}`);
  }
  if (entry.pattern) {
    lines.push(`- **Pattern:** \`${entry.pattern}\``);
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Promote only `status === 'verified' && (evidence_grade === 'E2' || evidence_grade === 'E3')`
 * playbook rules and `status === 'locked'` anti-patterns into
 * `<memoryRoot>/03_Resources/lessons/<last_validated>-<slug>.md`.
 */
export function promoteLessons(
  memoryRoot: string,
  rules: PlaybookRule[],
  antiPatterns: AntiPatternEntry[]
): number {
  const eligibleRules = rules.filter(
    (rule) =>
      rule.status === 'verified' &&
      (rule.evidence_grade === 'E2' || rule.evidence_grade === 'E3')
  );
  const eligibleAntiPatterns = antiPatterns.filter((entry) => entry.status === 'locked');

  const total = eligibleRules.length + eligibleAntiPatterns.length;
  if (total === 0) {
    return 0;
  }

  const lessonsDir = path.join(memoryRoot, '03_Resources', 'lessons');
  fs.mkdirSync(lessonsDir, { recursive: true });

  for (const rule of eligibleRules) {
    const datePrefix = normalizeValidationDate(rule.last_validated);
    const slug = slugifyLesson(rule.id, rule.statement);
    const filePath = path.join(lessonsDir, `${datePrefix}-${slug}.md`);
    fs.writeFileSync(filePath, formatRuleLesson(rule), 'utf8');
  }

  for (const entry of eligibleAntiPatterns) {
    const datePrefix = normalizeValidationDate(entry.last_validated);
    const slug = slugifyLesson(entry.id, entry.statement);
    const filePath = path.join(lessonsDir, `${datePrefix}-${slug}.md`);
    fs.writeFileSync(filePath, formatAntiPatternLesson(entry), 'utf8');
  }

  return total;
}
