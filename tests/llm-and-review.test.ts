import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { parseReviewOutput, buildReviewPrompt } from '../src/llm/contract.js';
import { detectAvailableCliAdapters, createLlmAdapter } from '../src/llm/adapters.js';
import { runReview } from '../src/commands/review.js';
import { saveConfig } from '../src/core/config.js';
import { saveCredentials } from '../src/core/credentials.js';
import { resolveCrealoopPaths } from '../src/core/paths.js';
import {
  appendJsonl,
  initStateDir,
  readJsonl,
  readYamlFile,
  stateCheck,
  writeYamlFile
} from '../src/core/state.js';
import type {
  CrealoopConfig,
  CrealoopCredentials,
  HealthState,
  LlmAdapter,
  PendingReviewItem,
  PlaybookRule,
  AntiPatternEntry,
  PredictionRecord
} from '../src/types.js';

const origTmpDir = process.env.TMPDIR;
const origTemp = process.env.TEMP;
const origTmp = process.env.TMP;
const suiteTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-t7-llm-'));

test.before(() => {
  process.env.TMPDIR = suiteTmp;
  process.env.TEMP = suiteTmp;
  process.env.TMP = suiteTmp;
});

test.after(() => {
  if (origTmpDir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = origTmpDir;
  if (origTemp === undefined) delete process.env.TEMP;
  else process.env.TEMP = origTemp;
  if (origTmp === undefined) delete process.env.TMP;
  else process.env.TMP = origTmp;
  fs.rmSync(suiteTmp, { recursive: true, force: true });
});

test('parseReviewOutput extracts fenced JSON and rejects prose/incomplete schema', () => {
  const fenced =
    'Here is the analysis:\n```json\n{"bottleneck":"Stop","peak_moment":"0:02","deltas":["d1"],"rule_updates":[],"anti_pattern_updates":[],"ab_drafts":["a"],"new_predictions":[],"five_line_log":"line1\\nline2\\nline3\\nline4\\nline5"}\n```';
  const parsed = parseReviewOutput(fenced);
  assert.equal(parsed.bottleneck, 'Stop');
  assert.deepEqual(parsed.deltas, ['d1']);

  assert.throws(() => parseReviewOutput('Just prose without JSON'), /ReviewOutput/i);
  assert.throws(() => parseReviewOutput('{"bottleneck":"Stop"}'), /ReviewOutput/i);
  assert.throws(
    () =>
      parseReviewOutput(
        JSON.stringify({
          bottleneck: 'Stop',
          peak_moment: '0:02',
          deltas: ['d1'],
          rule_updates: [],
          anti_pattern_updates: [],
          ab_drafts: ['a'],
          new_predictions: [{ hook_text: 'bad', p10: 50, p50: 20, p90: 40 }],
          five_line_log: 'l1\nl2'
        })
      ),
    /ReviewOutput|p10/i
  );
});

test('buildReviewPrompt redacts secrets and home paths before LLM dispatch', () => {
  const prompt = buildReviewPrompt(
    {
      lane: 'x-en',
      token: 'sk-proj-secret123456',
      bearer: 'Authorization: Bearer my-secret-token-9999',
      path: '/home/alice/secret',
      winPath: 'C:\\Users\\bob\\notes',
      email: 'alice@example.com'
    },
    'en'
  );
  assert.doesNotMatch(
    prompt,
    /sk-proj-secret123456|my-secret-token-9999|\/home\/alice|C:\\Users\\bob|C:\\\\Users\\\\bob|alice@example\.com/
  );
  assert.doesNotMatch(prompt, /bob/i);
  assert.doesNotMatch(prompt, /C:\\\\Users\\\\bob/i);
  assert.match(prompt, /ReviewOutput|bottleneck/);

  const koPrompt = buildReviewPrompt({ lane: 'x-ko' }, 'ko');
  assert.match(koPrompt, /x-ko/);
});

test('detectAvailableCliAdapters detects PATH executables and CLI/API/none LlmAdapters complete cleanly', async () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-cli-bin-'));
  const fakeBin = path.join(binDir, process.platform === 'win32' ? 'claude.cmd' : 'claude');
  if (process.platform === 'win32') {
    fs.writeFileSync(fakeBin, '@echo off\r\necho {"ok":true}\r\n');
  } else {
    fs.writeFileSync(
      fakeBin,
      `#!${process.execPath}\nconst fs=require('fs');const inp=fs.readFileSync(0,'utf8');process.stdout.write(JSON.stringify({received:inp}));\n`,
      { mode: 0o755 }
    );
    fs.chmodSync(fakeBin, 0o755);
  }

  const detected = detectAvailableCliAdapters({ ...process.env, PATH: binDir });
  assert.ok(detected.some((d) => d.id === 'claude'));

  // Test CliLlmAdapter.complete() passes redacted prompt on stdin
  const cliConfig: CrealoopConfig = {
    locale: 'en',
    active_profile: 'default',
    profiles: {
      default: {
        lanes: {},
        memory_root: binDir,
        llm: { mode: 'cli', cli_tool: 'claude' }
      }
    }
  };
  const cliAdapter = createLlmAdapter(cliConfig, {}, { env: { ...process.env, PATH: binDir } });
  assert.equal(await cliAdapter.isAvailable({ config: cliConfig, credentials: {}, locale: 'en' }), true);
  if (process.platform !== 'win32') {
    const cliOut = await cliAdapter.complete('Secret sk-proj-secret123456 at /home/alice/work', {
      config: cliConfig,
      credentials: {},
      locale: 'en'
    });
    const parsedCliOut = JSON.parse(cliOut) as { received: string };
    assert.doesNotMatch(parsedCliOut.received, /sk-proj-secret123456|\/home\/alice/);
  }

  // Test Anthropic and Gemini REST adapters with mock fetch
  const anthAdapter = createLlmAdapter(
    { mode: 'api', provider: 'anthropic', base_url: 'https://mock.local/v1' },
    { llm: { anthropic_api_key: 'sk-ant-dummy123456' } },
    {
      fetchImpl: async (url, init) => {
        assert.equal(String(url), 'https://mock.local/v1/messages');
        assert.doesNotMatch(String(init?.body ?? ''), /sk-proj-leak123456/);
        return new Response(JSON.stringify({ content: [{ text: '{"ok":"anthropic"}' }] }), { status: 200 });
      }
    }
  );
  assert.equal(
    await anthAdapter.complete('leak sk-proj-leak123456', {
      config: cliConfig,
      credentials: { llm: { anthropic_api_key: 'sk-ant-dummy123456' } },
      locale: 'en'
    }),
    '{"ok":"anthropic"}'
  );

  const gemAdapter = createLlmAdapter(
    { mode: 'api', provider: 'gemini', model: 'gemini-2.5-flash', base_url: 'https://mock.local/v1beta' },
    { llm: { gemini_api_key: 'AIzaDummyKey12345678' } },
    {
      fetchImpl: async (url, init) => {
        assert.match(String(url), /models\/gemini-2\.5-flash:generateContent$/);
        assert.doesNotMatch(String(init?.body ?? ''), /alice@example\.com/);
        return new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"ok":"gemini"}' }] } }] }),
          { status: 200 }
        );
      }
    }
  );
  assert.equal(
    await gemAdapter.complete('email alice@example.com', {
      config: cliConfig,
      credentials: { llm: { gemini_api_key: 'AIzaDummyKey12345678' } },
      locale: 'en'
    }),
    '{"ok":"gemini"}'
  );

  const baseConfig: CrealoopConfig = {
    locale: 'en',
    active_profile: 'default',
    profiles: {
      default: {
        lanes: {},
        memory_root: binDir,
        llm: { mode: 'none' }
      }
    }
  };
  const noneAdapter = createLlmAdapter(baseConfig, {});
  assert.equal(await noneAdapter.isAvailable({ config: baseConfig, credentials: {}, locale: 'en' }), false);
  await assert.rejects(() => noneAdapter.complete('hi', { config: baseConfig, credentials: {}, locale: 'en' }));

  // Test openai-compatible API adapter against local mock HTTP server
  let receivedBody = '';
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      receivedBody = Buffer.concat(chunks).toString('utf8');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: '{"bottleneck":"Stop","peak_moment":"0:01","deltas":[],"rule_updates":[],"anti_pattern_updates":[],"ab_drafts":[],"new_predictions":[],"five_line_log":"ok"}' } }]
        })
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  try {
    const apiConfig: CrealoopConfig = {
      locale: 'en',
      active_profile: 'default',
      profiles: {
        default: {
          lanes: {},
          memory_root: binDir,
          llm: {
            mode: 'api',
            provider: 'openai-compatible',
            model: 'local-model',
            base_url: `http://127.0.0.1:${port}/v1`
          }
        }
      }
    };
    const creds: CrealoopCredentials = { llm: { openai_compatible_api_key: 'sk-test-1234567890' } };
    const apiAdapter = createLlmAdapter(apiConfig, creds);
    assert.equal(await apiAdapter.isAvailable({ config: apiConfig, credentials: creds, locale: 'en' }), true);
    const out = await apiAdapter.complete('Secret sk-proj-9999999999 at /home/alice/x', {
      config: apiConfig,
      credentials: creds,
      locale: 'en'
    });
    assert.match(out, /Stop/);
    assert.doesNotMatch(receivedBody, /sk-proj-9999999999|\/home\/alice/);
  } finally {
    server.close();
  }
});

test('runReview supports --dry-run-prompt, --export-prompt/--apply, E3 proposal generation, and rollback on invalid LLM output', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-review-'));
  const stateDir = path.join(root, 'state');
  const memRoot = path.join(root, 'memory');
  initStateDir(stateDir, ['x-en']);

  writeYamlFile(path.join(stateDir, 'playbook/x-en/rules.yaml'), {
    rules: [
      {
        id: 'r-old',
        statement: 'Old weak rule',
        mechanism: 'unclear',
        lane: 'x-en',
        status: 'candidate',
        evidence_grade: 'E0',
        last_validated: '2026-12-01'
      }
    ]
  });

  const pendingItem: PendingReviewItem = {
    id: 'rev-1',
    lane: 'x-en',
    post_id: 'p1',
    reason: 'miss',
    status: 'pending',
    created_at: '2026-12-03T00:00:00Z',
    window_bucket: '6h',
    summary: 'Hook underperformed for /home/alice/drafts with sk-proj-abc123456789'
  };
  appendJsonl(path.join(stateDir, 'queue/pending-review.jsonl'), pendingItem);

  let llmCalled = false;
  const spyAdapter: LlmAdapter = {
    id: 'spy',
    kind: 'cli',
    isAvailable: async () => true,
    complete: async () => {
      llmCalled = true;
      return 'Not JSON prose';
    }
  };

  // 1) --dry-run-prompt: redacted prompt without mutating state or calling LLM
  const dryRes = await runReview({
    stateDir,
    memoryRoot: memRoot,
    lanes: ['x-en'],
    locale: 'en',
    dryRunPrompt: true,
    llmAdapter: spyAdapter
  });
  assert.equal(dryRes.ok, true);
  assert.equal(llmCalled, false);
  assert.ok(dryRes.prompt);
  assert.doesNotMatch(dryRes.prompt, /\/home\/alice|sk-proj-abc123456789/);
  assert.equal(
    readJsonl<PendingReviewItem>(path.join(stateDir, 'queue/pending-review.jsonl'))[0].status,
    'pending'
  );

  // 2) auto mode with invalid LLM output restores snapshot and marks queue item failed
  const preRules = fs.readFileSync(path.join(stateDir, 'playbook/x-en/rules.yaml'), 'utf8');
  const failRes = await runReview({
    stateDir,
    memoryRoot: memRoot,
    lanes: ['x-en'],
    locale: 'en',
    mode: 'auto',
    llmAdapter: spyAdapter
  });
  assert.equal(llmCalled, true);
  assert.equal(failRes.ok, false);
  assert.equal(failRes.rolledBack, true);
  assert.equal(fs.readFileSync(path.join(stateDir, 'playbook/x-en/rules.yaml'), 'utf8'), preRules);
  const failedQueue = readJsonl<PendingReviewItem>(path.join(stateDir, 'queue/pending-review.jsonl'));
  assert.equal(failedQueue[0].status, 'failed');
  assert.equal(stateCheck(stateDir, ['x-en']).ok, true);

  // Reset queue item to pending for --export-prompt + --apply test
  fs.writeFileSync(path.join(stateDir, 'queue/pending-review.jsonl'), `${JSON.stringify(pendingItem)}\n`);

  // 3) --export-prompt writes redacted prompt cleanly
  const exportPath = path.join(root, 'exported-prompt.txt');
  const expRes = await runReview({
    stateDir,
    memoryRoot: memRoot,
    lanes: ['x-en'],
    locale: 'en',
    exportPromptPath: exportPath
  });
  assert.equal(expRes.ok, true);
  assert.equal(fs.existsSync(exportPath), true);
  assert.doesNotMatch(fs.readFileSync(exportPath, 'utf8'), /\/home\/alice|sk-proj-abc123456789/);

  // 4) --apply updates rules, anti-patterns, compost, predictions, writes proposals/<YYYY-MM>-patch.md, and marks done
  const applyPayload = {
    bottleneck: 'Stop',
    peak_moment: '0:02',
    deltas: ['Used concrete number in first line'],
    rule_updates: [
      {
        id: 'r-new',
        action: 'add',
        statement: 'Lead with concrete numbers',
        mechanism: 'Raises stop rate',
        evidence_grade: 'E2',
        status: 'verified'
      },
      {
        id: 'r-old',
        action: 'compost',
        statement: 'Old weak rule'
      }
    ],
    anti_pattern_updates: [
      {
        id: 'ap-1',
        action: 'lock',
        statement: 'Avoid vague openers',
        keywords: ['amazing secret']
      }
    ],
    ab_drafts: ['Try numbered hook A vs question hook B'],
    new_predictions: [
      {
        hook_text: '3 local AI benchmarks that surprised us',
        kpi: 'likes',
        p10: 15,
        p50: 35,
        p90: 80,
        kill_condition: 'impressions < 300'
      }
    ],
    five_line_log: 'L1\nL2\nL3\nL4\nL5',
    e3_proposals: [
      {
        title: 'Cross-lane numeric hook rule',
        summary: 'Validated across X and YouTube',
        diff: '+ Lead every hook with a concrete benchmark'
      }
    ]
  };
  const applyPath = path.join(root, 'response.md');
  fs.writeFileSync(applyPath, `\`\`\`json\n${JSON.stringify(applyPayload, null, 2)}\n\`\`\``);

  const applyRes = await runReview({
    stateDir,
    memoryRoot: memRoot,
    lanes: ['x-en'],
    locale: 'en',
    applyPath
  });
  assert.equal(applyRes.ok, true);
  assert.equal(applyRes.processed, 1);

  const rulesDoc = readYamlFile<{ rules: PlaybookRule[] }>(
    path.join(stateDir, 'playbook/x-en/rules.yaml'),
    { rules: [] }
  );
  assert.ok(rulesDoc.rules.some((r) => r.id === 'r-new' && r.status === 'verified'));
  assert.ok(!rulesDoc.rules.some((r) => r.id === 'r-old'));

  const compostDoc = readYamlFile<{ compost: Array<{ id?: string; statement: string }> }>(
    path.join(stateDir, 'playbook/x-en/compost.yaml'),
    { compost: [] }
  );
  assert.ok(compostDoc.compost.some((c) => c.id === 'r-old'));

  const antiDoc = readYamlFile<{ anti_patterns: AntiPatternEntry[] }>(
    path.join(stateDir, 'playbook/x-en/anti-patterns.yaml'),
    { anti_patterns: [] }
  );
  assert.ok(antiDoc.anti_patterns.some((a) => a.id === 'ap-1' && a.status === 'locked'));

  const preds = readJsonl<PredictionRecord>(path.join(stateDir, 'ledger/x-en/predictions.jsonl'));
  assert.ok(preds.some((p) => p.hook_text === '3 local AI benchmarks that surprised us'));

  const proposals = fs.readdirSync(path.join(stateDir, 'proposals')).filter((f) => f.endsWith('-patch.md'));
  assert.equal(proposals.length, 1);
  assert.match(fs.readFileSync(path.join(stateDir, 'proposals', proposals[0]), 'utf8'), /Cross-lane numeric hook rule/);

  const doneQueue = readJsonl<PendingReviewItem>(path.join(stateDir, 'queue/pending-review.jsonl'));
  assert.equal(doneQueue[0].status, 'done');
  assert.ok(fs.existsSync(path.join(memRoot, '02_Areas/01_SNS-Growth/00_Dashboard.md')));
  assert.equal(stateCheck(stateDir, ['x-en']).ok, true);
});

test('runReview forwards profileName for LLM selection, validates lane against traversal/unknown lanes, and resets review_failed health on success', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-review-fixes-'));
  const ws = path.join(root, 'ws');
  const paths = resolveCrealoopPaths({ workspace: ws });
  const stateDir = paths.stateDir;
  const memRoot = path.join(root, 'memory');
  initStateDir(stateDir, ['x-en']);

  const validOutput = {
    bottleneck: 'Stop',
    peak_moment: '0:01',
    deltas: ['d1'],
    rule_updates: [{ action: 'add', statement: 'Rule from work profile', lane: 'x-en' }],
    anti_pattern_updates: [],
    ab_drafts: ['a'],
    new_predictions: [],
    five_line_log: 'l1\nl2\nl3\nl4\nl5'
  };

  let hitWorkServer = 0;
  const server = http.createServer((_req, res) => {
    hitWorkServer++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify(validOutput) } }]
      })
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  try {
    const cfg: CrealoopConfig = {
      locale: 'en',
      active_profile: 'default',
      profiles: {
        default: {
          lanes: { 'x-en': { platform: 'x', kpi: 'likes' } },
          memory_root: memRoot,
          state_dir: stateDir,
          llm: { mode: 'none' }
        },
        work: {
          lanes: { 'x-en': { platform: 'x', kpi: 'likes' } },
          memory_root: memRoot,
          state_dir: stateDir,
          llm: {
            mode: 'api',
            provider: 'openai-compatible',
            model: 'work-model',
            base_url: `http://127.0.0.1:${port}/v1`
          }
        }
      }
    };
    saveConfig(paths.configPath, cfg);
    saveCredentials(paths.credentialsPath, {});

    // Seed review_failed health with existing consecutive_parser_failures: 2
    fs.writeFileSync(
      path.join(stateDir, 'queue/health.json'),
      JSON.stringify({
        status: 'review_failed',
        consecutive_parser_failures: 2,
        last_error: 'previous parse error',
        updated_at: '2026-12-02T00:00:00Z'
      })
    );

    const item: PendingReviewItem = {
      id: 'rev-profile-1',
      lane: 'x-en',
      post_id: 'p1',
      reason: 'miss',
      status: 'pending',
      created_at: '2026-12-03T00:00:00Z',
      window_bucket: '6h',
      summary: 'Miss summary'
    };
    appendJsonl(path.join(stateDir, 'queue/pending-review.jsonl'), item);

    // 1) profileName: 'work' selects work profile's LLM instead of default ('none'),
    // and resets health.status from 'review_failed' -> 'ok' while preserving consecutive_parser_failures
    const res = await runReview({
      stateDir,
      memoryRoot: memRoot,
      lanes: ['x-en'],
      profileName: 'work',
      config: cfg,
      credentials: {},
      mode: 'auto'
    });
    assert.equal(res.ok, true);
    assert.equal(hitWorkServer, 1);

    const healthAfter = JSON.parse(
      fs.readFileSync(path.join(stateDir, 'queue/health.json'), 'utf8')
    ) as HealthState;
    assert.equal(healthAfter.status, 'ok');
    assert.equal(healthAfter.consecutive_parser_failures, 2);
    assert.equal(healthAfter.last_error, undefined);

    // 2) Reject path traversal and unknown lane in parseReviewOutput and runReview
    assert.throws(
      () =>
        parseReviewOutput(
          JSON.stringify({
            ...validOutput,
            rule_updates: [{ action: 'add', statement: 'evil', lane: '../../outside' }]
          })
        ),
      /ReviewOutput|lane/i
    );

    const badApplyFile = path.join(root, 'bad-lane.json');
    fs.writeFileSync(
      badApplyFile,
      JSON.stringify({
        ...validOutput,
        rule_updates: [{ action: 'add', statement: 'unknown lane', lane: 'not-configured' }]
      })
    );
    await assert.rejects(
      () =>
        runReview({
          stateDir,
          memoryRoot: memRoot,
          lanes: ['x-en'],
          applyPath: badApplyFile
        }),
      /target lane/i
    );
    assert.equal(fs.existsSync(path.join(stateDir, 'playbook/not-configured')), false);

    // Unknown lane returned by LLM in auto mode triggers rollback & marks item failed
    appendJsonl(path.join(stateDir, 'queue/pending-review.jsonl'), {
      ...item,
      id: 'rev-bad-lane'
    });
    const badLaneLlm: LlmAdapter = {
      id: 'bad-lane',
      kind: 'cli',
      isAvailable: async () => true,
      complete: async () =>
        JSON.stringify({
          ...validOutput,
          rule_updates: [{ action: 'add', statement: 'unknown lane', lane: 'ghost-lane' }]
        })
    };
    const badAutoRes = await runReview({
      stateDir,
      memoryRoot: memRoot,
      lanes: ['x-en'],
      mode: 'auto',
      llmAdapter: badLaneLlm
    });
    assert.equal(badAutoRes.ok, false);
    assert.equal(badAutoRes.rolledBack, true);
    assert.equal(fs.existsSync(path.join(stateDir, 'playbook/ghost-lane')), false);
  } finally {
    server.close();
  }
});
