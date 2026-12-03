/** English message dictionary for crealoop CLI and Markdown outputs. */
export const en = {
  // CLI Menus
  'cli.title': 'crealoop — Closed-Loop Content Learning CLI',
  'cli.banner.health': 'Health: {status} | Pending: {pending} | Calibration Hit Rate: {hitRate}',
  'cli.menu.prompt': 'Select an action',
  'cli.menu.draft': '1) Draft — Preload memory, lock prediction & run QA gates',
  'cli.menu.collect': '2) Collect — Gather metrics, bind drafts & score outcomes',
  'cli.menu.review': '3) Review — Diagnose misses/outliers with rollback safety',
  'cli.menu.memory': '4) Memory — Sync Second Brain mirror & E2+/locked lessons',
  'cli.menu.doctor': '5) Doctor — Inspect credentials, CDP, LLM & scheduler health',
  'cli.menu.auth_provider_schedule': '6) Auth / Provider / Schedule — Manage accounts, adapters & automation',
  'cli.menu.demo': '7) Demo — Experience the full learning loop in 10 seconds',
  'cli.menu.exit': 'Exit',
  'cli.cancelled': 'Operation cancelled.',
  'cli.unknown_command': 'Unknown command: {command}',

  // Init
  'init.title': 'Initialize crealoop workspace',
  'init.complete': 'Workspace initialized at {path}.',
  'init.gitignore_updated': 'Updated .gitignore with secret and browser-profile exclusions: {entries}',
  'init.imported_state': 'Imported existing state directory from {path}.',

  // Draft & QA
  'draft.title': 'Stage 0: Pre-publish hypothesis & QA gates',
  'draft.preloaded': 'Stage 0 memory preloaded ({lane}): rules={rules}, locked anti-patterns={lockedAnti}, recent predictions={predictions}, lessons={lessons}.',
  'draft.passed': 'Draft {id} registered in lane {lane}.',
  'draft.blocked': 'Draft blocked by QA gate ({gate}): {reasons}',
  'draft.warn': 'QA warning ({gate}): {reasons}',
  'draft.semantic_warn': 'Semantic QA warning ({gate}): {reasons}',

  // Collect
  'collect.title': 'Stage 1: Metric collection & draft binding',
  'collect.paused': 'Pause file detected; skipping collection cleanly.',
  'collect.summary': 'Collected {appended} new snapshots, expired {expired} drafts, queued {enqueued} reviews.',
  'collect.auth_expired': 'Authentication expired for {platform}; run "crealoop auth repair".',

  // Review
  'review.title': 'Stage 2: Event-driven diagnosis & memory update',
  'review.empty': 'No pending review items; skipping LLM call.',
  'review.done': 'Processed {processed} review items cleanly.',
  'review.rolled_back': 'Review failed validation; rolled back state snapshot cleanly.',
  'review.exported_prompt': 'Redacted review prompt written to {path}.',
  'review.decision_warning': 'Jev cross-check warning: {warning}',
  'review.decision_downgraded': 'Jev cross-check downgraded {count} unsupported rule(s) to E1: {rules}',

  // Memory
  'memory.title': 'Stage 3: Second Brain Markdown mirror',
  'memory.synced': 'Synced {files} files and promoted {lessons} verified/locked lessons.',

  // Doctor
  'doctor.title': 'crealoop Doctor Diagnostics',
  'doctor.ok': 'All {count} checks passed.',
  'doctor.issues': '{passed} passed, {failed} checks require attention.',
  'doctor.decision_ready': 'Decision judge ready (mode={mode}, model={model}, available={available}).',
  'doctor.decision_disabled': 'Decision judge disabled (mode=none, model=none, available=false).',
  'doctor.decision_unavailable': 'Decision judge unavailable (mode={mode}, model={model}, available={available}).',

  // Auth / Provider / Schedule
  'auth.title': 'BYOC Authentication',
  'auth.browser_waiting': 'Complete sign-in in the opened browser window...',
  'auth.ok': 'Authentication verified for {platform}.',
  'auth.repair_none': 'No expired platforms detected.',
  'auth.repair_done': 'Repaired authentication for: {platforms}',
  'provider.listed': 'Registered providers: {count}',
  'schedule.installed': 'Installed {driver} schedule cleanly.',

  // Demo
  'demo.title': 'crealoop Sandbox Demo',
  'demo.complete': 'Demo completed in {ms}ms. Dashboard generated at {path}.',

  // Markdown Mirror Headings
  'dashboard.title': 'Content Learning Dashboard',
  'dashboard.health': 'System Health',
  'dashboard.queue': 'Pending Review Queue',
  'dashboard.calibration': 'Prediction Calibration',
  'dashboard.notes': 'Notes',
  'playbook.title': 'Lane Playbook',
  'playbook.verified_rules': 'Verified Rules',
  'playbook.candidate_rules': 'Candidate Rules',
  'playbook.anti_patterns': 'Anti-Patterns',
  'weekly.title': 'Weekly Learning Digest',
} as const;

export type I18nKey = keyof typeof en;
