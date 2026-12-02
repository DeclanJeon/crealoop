import fs from 'node:fs';
import path from 'node:path';
import { syncMemoryMirror } from '../memory/mirror.js';
import type { Locale } from '../types.js';

/** Options for Stage 3 `runMemory()`. */
export interface MemoryOptions {
  action: 'sync' | 'show';
  stateDir: string;
  memoryRoot: string;
  lanes: string[];
  locale?: Locale;
  postSyncCmd?: string[];
}

/** Structured result returned by `runMemory()`. */
export interface MemoryResult {
  ok: boolean;
  action: 'sync' | 'show';
  dashboardPath: string;
  filesWritten?: string[];
  lessonsPromoted?: number;
  content?: string;
  lessonFiles?: string[];
}

/**
 * Stage 3: Synchronize the pure-JS Second Brain Markdown mirror (`sync`) or
 * inspect the current dashboard and promoted lesson files (`show`).
 */
export async function runMemory(opts: MemoryOptions): Promise<MemoryResult> {
  const locale: Locale = opts.locale ?? 'en';
  const dashboardPath = path.join(
    opts.memoryRoot,
    '02_Areas',
    '01_SNS-Growth',
    '00_Dashboard.md'
  );
  const lessonsDir = path.join(opts.memoryRoot, '03_Resources', 'lessons');

  if (opts.action === 'sync') {
    const res = syncMemoryMirror({
      memoryRoot: opts.memoryRoot,
      stateDir: opts.stateDir,
      lanes: opts.lanes,
      locale,
      postSyncCmd: opts.postSyncCmd
    });
    return {
      ok: true,
      action: 'sync',
      dashboardPath,
      filesWritten: res.filesWritten,
      lessonsPromoted: res.lessonsPromoted
    };
  }

  let filesWritten: string[] | undefined;
  let lessonsPromoted: number | undefined;
  if (!fs.existsSync(dashboardPath)) {
    const res = syncMemoryMirror({
      memoryRoot: opts.memoryRoot,
      stateDir: opts.stateDir,
      lanes: opts.lanes,
      locale,
      postSyncCmd: opts.postSyncCmd
    });
    filesWritten = res.filesWritten;
    lessonsPromoted = res.lessonsPromoted;
  }

  const content = fs.existsSync(dashboardPath)
    ? fs.readFileSync(dashboardPath, 'utf8')
    : '';
  const lessonFiles = fs.existsSync(lessonsDir)
    ? fs
        .readdirSync(lessonsDir)
        .filter((f) => f.endsWith('.md'))
        .sort()
    : [];

  return {
    ok: true,
    action: 'show',
    dashboardPath,
    content,
    lessonFiles,
    ...(filesWritten ? { filesWritten } : {}),
    ...(lessonsPromoted !== undefined ? { lessonsPromoted } : {})
  };
}
