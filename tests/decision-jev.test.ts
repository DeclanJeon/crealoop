import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli } from '../src/cli.js';
import { saveConfig } from '../src/core/config.js';
import { resolveCrealoopPaths } from '../src/core/paths.js';
import { initStateDir, readJsonl, readYamlFile, stateCheck, writeYamlFile } from '../src/core/state.js';
import { runDoctor } from '../src/commands/doctor.js';
import { runDraft } from '../src/commands/draft.js';
import { runReview } from '../src/commands/review.js';
import {
  DEFAULT_JEV_MODEL,
  DEFAULT_OPENROUTER_BASE_URL,
  NoneDecisionAdapter,
  OpenRouterJevDecisionAdapter,
  createDecisionAdapter,
  redactUnknown,
  resolvePiOpenRouterKey
} from '../src/decision/openrouter-jev.js';
import {
  crossCheckReviewWithJev,
  evaluateTriState,
  runSemanticDraftGates
} from '../src/qa/semantic-gates.js';
import type {
  AntiPatternEntry,
  CrealoopConfig,
  DecisionAdapter,
  DecisionCalibrationRecord,
  DecisionContext,
  LlmAdapter,
  PendingReviewItem,
  PlaybookRule,
  PredictionRecord,
  QaResult,
  ReviewOutput
} from '../src/types.js';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

test('OpenRouterJevDecisionAdapter handles bool->noul, state-image-urls, redaction, and usage parsing', async () => {
  const fakeKey = ['sk', 'or', 'v1', 'unit', 'test', '9999'].join('-');
  const fakeSecret = ['sk', 'proj', 'leak1234567890'].join('-');
  const fakeHomePath = '/' + ['home', 'alice', 'workspace', 'draft.md'].join('/');
  const fakeWinPath = ['C:', 'Users', 'bob', 'notes.txt'].join('\\');
  const fakeBearer = 'Authorization: Bearer ' + ['tok', 'secret', '9876'].join('_');
  const fakeEmail = 'creator' + '@' + 'example.com';

  let capturedUrl = '';
  let capturedHeaders: Record<string, string> = {};
  let capturedBody: Record<string, unknown> = {};
  let capturedSignal: AbortSignal | undefined;

  const adapter = new OpenRouterJevDecisionAdapter({
    mode: 'openrouter',
    credentials: { decision: { openrouter_api_key: fakeKey } },
    baseUrl: `${DEFAULT_OPENROUTER_BASE_URL}///`,
    fetchFn: async (input, init) => {
      capturedUrl = String(input);
      capturedSignal = init?.signal ?? undefined;
      capturedHeaders = Object.fromEntries(
        Object.entries((init?.headers as Record<string, string>) ?? {}).map(([k, v]) => [
          k.toLowerCase(),
          v
        ])
      );
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: 'gen-jev-1',
          usage: { input_tokens: 120, output_tokens: 4, cost: 0.00042 },
          answers: {
            q_bool: { type: 'noul', noul: 0.82 },
            q_choice: {
              type: 'choice',
              choice: 'Stop',
              probabilities: { Distribution: 0.1, Stop: 0.72, Dwell: 0.12, Amplify: 0.06 },
              confidence: 0.72
            }
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
  });

  assert.equal(await adapter.isAvailable(), true);
  assert.equal(adapter.model, DEFAULT_JEV_MODEL);

  const ctx: DecisionContext = {
    state: {
      hook_text: `Secret ${fakeSecret} from ${fakeHomePath}`,
      nested: { win: fakeWinPath, bearer: fakeBearer, email: fakeEmail }
    },
    images: [{ mimeType: 'image/png', data: 'AQID' }],
    questions: {
      q_bool: {
        type: 'bool',
        instructions: `Check ${fakeHomePath}`,
        criteria: { true: `Contains ${fakeEmail}`, false: 'Clean' }
      },
      q_choice: {
        type: 'choice',
        instructions: 'Pick bottleneck',
        criteria: {
          Distribution: 'Low reach',
          Stop: 'Low CTR',
          Dwell: 'Early drop',
          Amplify: 'Low shares'
        }
      }
    }
  };

  const result = await adapter.classify(ctx);
  assert.equal(capturedUrl, 'https://openrouter.ai/api/v1/systemone');
  assert.ok(capturedSignal instanceof AbortSignal, 'Expected default AbortSignal.timeout');
  assert.equal(capturedHeaders.authorization, `Bearer ${fakeKey}`);
  assert.equal(capturedHeaders['content-type'], 'application/json');
  assert.equal(capturedBody.model, DEFAULT_JEV_MODEL);

  // bool converted to wire type 'noul'
  const wireQuestions = capturedBody.questions as Record<string, Record<string, unknown>>;
  assert.equal(wireQuestions.q_bool.type, 'noul');
  assert.equal(wireQuestions.q_choice.type, 'choice');

  // images wrapped as OpenRouter state-image-urls
  assert.ok(Array.isArray(capturedBody.state));
  const stateParts = capturedBody.state as unknown[];
  assert.equal(stateParts.length, 2);
  assert.deepEqual(stateParts[0], {
    type: 'image_url',
    image_url: { url: 'data:image/png;base64,AQID' }
  });

  // secrets and paths scrubbed before network dispatch
  const serializedWire = JSON.stringify(capturedBody);
  assert.doesNotMatch(serializedWire, /leak1234567890|alice|bob|tok_secret_9876|creator@example\.com/i);

  // parsed answers & usage
  assert.deepEqual(result.answers.q_bool, { type: 'bool', probability: 0.82 });
  assert.deepEqual(result.answers.q_choice, {
    type: 'choice',
    choice: 'Stop',
    probabilities: { Distribution: 0.1, Stop: 0.72, Dwell: 0.12, Amplify: 0.06 },
    confidence: 0.72
  });
  assert.equal(result.usage?.inputTokens, 120);
  assert.equal(result.usage?.outputTokens, 4);
  assert.equal(result.usage?.cost, 0.00042);

  // redactUnknown works independently without mutating input
  const rawInput = { a: fakeHomePath, arr: [fakeEmail] };
  const scrubbed = redactUnknown(rawInput);
  assert.match(String(scrubbed.a), /\[REDACTED_USER\]/);
  assert.equal(rawInput.a, fakeHomePath);

  // invalid noul probability is rejected
  const badAdapter = new OpenRouterJevDecisionAdapter({
    mode: 'openrouter',
    credentials: { decision: { openrouter_api_key: fakeKey } },
    fetchFn: async () =>
      new Response(JSON.stringify({ answers: { q_bool: { type: 'noul', noul: 1.5 } } }), {
        status: 200
      })
  });
  await assert.rejects(
    () =>
      badAdapter.classify({
        state: { text: 'test' },
        questions: { q_bool: { type: 'bool', instructions: 'x', criteria: { true: 't', false: 'f' } } }
      }),
    /probability|noul|range/i
  );

  // nested result.answers shape is supported & >4 images are rejected before fetch
  let fetchCountOnLimit = 0;
  const nestedAdapter = new OpenRouterJevDecisionAdapter({
    mode: 'openrouter',
    credentials: { decision: { openrouter_api_key: fakeKey } },
    fetchFn: async () => {
      fetchCountOnLimit++;
      return new Response(
        JSON.stringify({ result: { answers: { q_bool: { type: 'noul', noul: 0.25 } } } }),
        { status: 200 }
      );
    }
  });
  const nestedRes = await nestedAdapter.classify({
    state: { text: 'no image' },
    questions: { q_bool: { type: 'bool', instructions: 'x', criteria: { true: 't', false: 'f' } } }
  });
  assert.deepEqual(nestedRes.answers.q_bool, { type: 'bool', probability: 0.25 });
  await assert.rejects(
    () =>
      nestedAdapter.classify({
        state: { text: 'too many' },
        images: Array.from({ length: 5 }, () => ({ mimeType: 'image/png', data: 'AQID' })),
        questions: { q_bool: { type: 'bool', instructions: 'x', criteria: { true: 't', false: 'f' } } }
      }),
    /at most 4/i
  );
  assert.equal(fetchCountOnLimit, 1);
});

test('pi mode resolves OpenRouter key via resolvePiOpenRouterKey and caches in memory only', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-pi-key-'));
  try {
    let execArgs: { file?: string; args?: readonly string[]; shell?: unknown } = {};
    const resolved = resolvePiOpenRouterKey((file, args, options) => {
      execArgs = { file, args, shell: options?.shell };
      return '  pi-or-secret-token  \n';
    });
    assert.equal(resolved, 'pi-or-secret-token');
    assert.equal(execArgs.file, 'pi');
    assert.deepEqual(execArgs.args, ['auth', 'print-api-key', '--provider', 'openrouter']);
    assert.equal(execArgs.shell, false);

    assert.equal(
      resolvePiOpenRouterKey((_file, args) => {
        if (args[1] === 'print-api-key') throw new Error('oauth only');
        return '  oauth-bearer-tok  \n';
      }),
      'oauth-bearer-tok'
    );

    assert.equal(
      resolvePiOpenRouterKey(() => {
        throw new Error('ENOENT');
      }),
      ''
    );

    const cfg: CrealoopConfig = {
      locale: 'en',
      active_profile: 'default',
      profiles: {
        default: {
          lanes: { 'x-en': { platform: 'x', kpi: 'likes' } },
          memory_root: dir,
          llm: { mode: 'none' },
          decision: { mode: 'none' }
        },
        pi_profile: {
          lanes: { 'x-en': { platform: 'x', kpi: 'likes' } },
          memory_root: dir,
          llm: { mode: 'none' },
          decision: { mode: 'pi', model: '~typesafe/jev-latest' }
        }
      }
    };

    const noneAdapter = createDecisionAdapter(cfg, {});
    assert.ok(noneAdapter instanceof NoneDecisionAdapter);
    assert.equal(noneAdapter.id, 'none');
    assert.equal(await noneAdapter.isAvailable(), false);
    await assert.rejects(() =>
      noneAdapter.classify({ state: {}, questions: {} })
    );

    let resolverCalls = 0;
    let seenAuth = '';
    const piAdapter = createDecisionAdapter(cfg, {}, {
      profileName: 'pi_profile',
      piKeyResolver: () => {
        resolverCalls++;
        return 'pi-cached-key-only-in-memory';
      },
      fetchFn: async (_url, init) => {
        const h = (init?.headers as Record<string, string>) ?? {};
        seenAuth = h.Authorization ?? h.authorization ?? '';
        return new Response(
          JSON.stringify({ answers: { q: { type: 'noul', noul: 0.9 } } }),
          { status: 200 }
        );
      }
    });

    assert.equal(await piAdapter.isAvailable(), true);
    await piAdapter.classify({
      state: { hook: 'test' },
      questions: { q: { type: 'bool', instructions: 'ok?', criteria: { true: 'yes', false: 'no' } } }
    });
    await piAdapter.classify({
      state: { hook: 'test2' },
      questions: { q: { type: 'bool', instructions: 'ok?', criteria: { true: 'yes', false: 'no' } } }
    });
    assert.equal(resolverCalls, 1);
    assert.equal(seenAuth, 'Bearer pi-cached-key-only-in-memory');
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('evaluateTriState and runSemanticDraftGates enforce 2-stage short-circuit, thresholds, image loading, fallback, and calibration log', async () => {
  // Violation thresholds
  assert.equal(evaluateTriState(0.75, { direction: 'violation', high: 0.75, low: 0.45 }), 'FAIL');
  assert.equal(evaluateTriState(0.74, { direction: 'violation', high: 0.75, low: 0.45 }), 'WARN');
  assert.equal(evaluateTriState(0.45, { direction: 'violation', high: 0.75, low: 0.45 }), 'WARN');
  assert.equal(evaluateTriState(0.44, { direction: 'violation', high: 0.75, low: 0.45 }), 'PASS');

  // Compliance thresholds
  assert.equal(evaluateTriState(0.7, { direction: 'compliance', high: 0.7, low: 0.45 }), 'PASS');
  assert.equal(evaluateTriState(0.69, { direction: 'compliance', high: 0.7, low: 0.45 }), 'WARN');
  assert.equal(evaluateTriState(0.45, { direction: 'compliance', high: 0.7, low: 0.45 }), 'WARN');
  assert.equal(evaluateTriState(0.44, { direction: 'compliance', high: 0.7, low: 0.45 }), 'FAIL');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-sem-gates-'));
  try {
    const stateDir = path.join(dir, 'state');
    initStateDir(stateDir, ['yt-en']);
    const thumbPath = path.join(dir, 'thumb.png');
    fs.writeFileSync(thumbPath, Buffer.from(TINY_PNG_BASE64, 'base64'));

    const antiPatterns: AntiPatternEntry[] = [
      {
        id: 'ap-locked-1',
        statement: 'Do not imply guaranteed overnight wealth',
        status: 'locked',
        count: 3,
        last_validated: '2026-12-03'
      },
      {
        id: 'ap-cand-ignore',
        statement: 'Candidate only should be skipped',
        status: 'candidate',
        count: 1,
        last_validated: '2026-12-03'
      }
    ];

    let spyCalls = 0;
    let lastContext: DecisionContext | undefined;
    const spyAdapter: DecisionAdapter = {
      id: 'openrouter-jev',
      mode: 'openrouter',
      model: DEFAULT_JEV_MODEL,
      isAvailable: async () => true,
      classify: async (ctx) => {
        spyCalls++;
        lastContext = ctx;
        return {
          model: DEFAULT_JEV_MODEL,
          answers: {
            ap_0: { type: 'bool', probability: 0.8 },
            hook_aligned: { type: 'bool', probability: 0.6 },
            demand_grounded: { type: 'bool', probability: 0.85 }
          }
        };
      }
    };

    // 1) Short-circuit when Stage 1 deterministic already FAILED (0 Jev calls)
    const deterministicFail: QaResult[] = [
      { gate: 'G-DEMAND', status: 'FAIL', reasons: ['Missing hypothesis'] },
      { gate: 'G-ANTI', status: 'PASS', reasons: [] },
      { gate: 'G-HOOK', status: 'PASS', reasons: [] }
    ];
    const shortRes = await runSemanticDraftGates(
      { platform: 'youtube', hook_text: 'Test hook' },
      antiPatterns,
      deterministicFail,
      spyAdapter,
      { stateDir, lane: 'yt-en' }
    );
    assert.equal(spyCalls, 0);
    assert.deepEqual(shortRes, deterministicFail);

    // 2) Batched 1-call semantic evaluation with thumbnail PNG and threshold mapping
    const deterministicPass: QaResult[] = [
      { gate: 'G-DEMAND', status: 'PASS', reasons: [] },
      { gate: 'G-ANTI', status: 'PASS', reasons: [] },
      { gate: 'G-HOOK', status: 'PASS', reasons: [] }
    ];
    const semRes = await runSemanticDraftGates(
      {
        platform: 'youtube',
        hook_text: 'Retire in 7 days with zero skill',
        title: 'Earn fast now',
        opening_3s: 'Earn fast now with this step',
        hypothesis: 'Beginners click concrete income timelines',
        p10: 100,
        p50: 300,
        p90: 800,
        kill_condition: 'views < 200',
        thumbnailPath: thumbPath
      },
      antiPatterns,
      deterministicPass,
      spyAdapter,
      { stateDir, lane: 'yt-en' }
    );
    assert.equal(spyCalls, 1);
    assert.ok(lastContext);
    assert.deepEqual(Object.keys(lastContext.questions).sort(), [
      'ap_0',
      'demand_grounded',
      'hook_aligned'
    ]);
    assert.equal(lastContext.images?.length, 1);
    assert.equal(lastContext.images?.[0].mimeType, 'image/png');

    const antiRes = semRes.find((g) => g.gate === 'G-ANTI')!;
    const hookRes = semRes.find((g) => g.gate === 'G-HOOK')!;
    const demandRes = semRes.find((g) => g.gate === 'G-DEMAND')!;
    assert.equal(antiRes.status, 'FAIL');
    assert.deepEqual(antiRes.matchedIds, ['ap-locked-1']);
    assert.equal(hookRes.status, 'WARN');
    assert.equal(demandRes.status, 'PASS');

    const calRecords = readJsonl<DecisionCalibrationRecord>(
      path.join(stateDir, 'calibration', 'decisions.jsonl')
    );
    assert.equal(calRecords.length, 3);
    assert.ok(calRecords.some((r) => r.question_id === 'ap_0' && r.probability === 0.8));

    // 3) Unavailable/throwing adapter falls back to WARN by default, FAIL when strict=true
    const throwingAdapter: DecisionAdapter = {
      id: 'openrouter-jev',
      mode: 'openrouter',
      model: DEFAULT_JEV_MODEL,
      isAvailable: async () => true,
      classify: async () => {
        throw new Error('Network timeout');
      }
    };
    const warnFallback = await runSemanticDraftGates(
      { platform: 'x', hook_text: 'Clean hook' },
      [],
      deterministicPass,
      throwingAdapter
    );
    assert.equal(warnFallback.some((g) => g.status === 'FAIL'), false);
    assert.equal(warnFallback.some((g) => g.status === 'WARN'), true);

    const strictFail = await runSemanticDraftGates(
      { platform: 'x', hook_text: 'Clean hook' },
      [],
      deterministicPass,
      throwingAdapter,
      { strict: true }
    );
    assert.equal(strictFail.some((g) => g.status === 'FAIL'), true);

    // 4) Semantic G-HOOK and G-DEMAND FAIL below 0.45, and unreadable thumbnailPath is ignored safely
    const failHookDemandAdapter: DecisionAdapter = {
      id: 'openrouter-jev',
      mode: 'openrouter',
      model: DEFAULT_JEV_MODEL,
      isAvailable: async () => true,
      classify: async (ctx) => {
        assert.equal(ctx.images, undefined);
        return {
          model: DEFAULT_JEV_MODEL,
          answers: {
            hook_aligned: { type: 'bool', probability: 0.3 },
            demand_grounded: { type: 'bool', probability: 0.2 }
          }
        };
      }
    };
    const hookDemandFailRes = await runSemanticDraftGates(
      {
        platform: 'youtube',
        hook_text: 'Test',
        thumbnailPath: path.join(dir, 'missing-thumb.png')
      },
      [],
      deterministicPass,
      failHookDemandAdapter
    );
    assert.equal(hookDemandFailRes.find((g) => g.gate === 'G-HOOK')?.status, 'FAIL');
    assert.equal(hookDemandFailRes.find((g) => g.gate === 'G-DEMAND')?.status, 'FAIL');

    // 5) quick mode caps semantic G-HOOK and G-DEMAND at WARN while keeping G-ANTI FAIL
    const quickModeRes = await runSemanticDraftGates(
      {
        platform: 'youtube',
        mode: 'quick',
        hook_text: 'Quick hype draft',
        title: 'Quick hype draft',
        opening_3s: 'Quick hype draft opener'
      },
      [antiPatterns[0]],
      deterministicPass,
      {
        id: 'openrouter-jev',
        mode: 'openrouter',
        model: DEFAULT_JEV_MODEL,
        isAvailable: async () => true,
        classify: async () => ({
          model: DEFAULT_JEV_MODEL,
          answers: {
            ap_0: { type: 'bool', probability: 0.88 },
            hook_aligned: { type: 'bool', probability: 0.15 },
            demand_grounded: { type: 'bool', probability: 0.2 }
          }
        })
      }
    );
    assert.equal(quickModeRes.find((g) => g.gate === 'G-HOOK')?.status, 'WARN');
    assert.equal(quickModeRes.find((g) => g.gate === 'G-DEMAND')?.status, 'WARN');
    assert.equal(quickModeRes.find((g) => g.gate === 'G-ANTI')?.status, 'FAIL');

    // 6) text-only x draft without title/thumbnail_text/thumbnailPath/opening_3s skips hook_aligned
    let seenQuestionsForTextOnly: string[] = [];
    const textOnlyRes = await runSemanticDraftGates(
      {
        platform: 'x',
        mode: 'regular',
        hook_text: 'Text-only X post hook',
        hypothesis: 'Builders reply to specific benchmarks',
        p10: 10,
        p50: 25,
        p90: 60,
        kill_condition: 'impressions < 300'
      },
      [],
      deterministicPass,
      {
        id: 'openrouter-jev',
        mode: 'openrouter',
        model: DEFAULT_JEV_MODEL,
        isAvailable: async () => true,
        classify: async (ctx) => {
          seenQuestionsForTextOnly = Object.keys(ctx.questions);
          assert.equal(ctx.questions.hook_aligned, undefined);
          return {
            model: DEFAULT_JEV_MODEL,
            answers: {
              demand_grounded: { type: 'bool', probability: 0.85 }
            }
          };
        }
      }
    );
    assert.deepEqual(seenQuestionsForTextOnly, ['demand_grounded']);
    assert.equal(textOnlyRes.find((g) => g.gate === 'G-HOOK')?.status, 'PASS');
    assert.equal(textOnlyRes.find((g) => g.gate === 'G-DEMAND')?.status, 'PASS');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('crossCheckReviewWithJev and runReview downgrade unsupported E2/E3 rules to E1 and record calibration', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-jev-review-'));
  try {
    const stateDir = path.join(dir, 'state');
    const memRoot = path.join(dir, 'memory');
    initStateDir(stateDir, ['x-en']);

    const pending: PendingReviewItem = {
      id: 'rev-jev-1',
      lane: 'x-en',
      post_id: 'post-1',
      reason: 'miss',
      status: 'pending',
      created_at: '2026-12-03T00:00:00Z',
      window_bucket: '6h',
      summary: 'Missed likes target'
    };
    fs.writeFileSync(
      path.join(stateDir, 'queue/pending-review.jsonl'),
      `${JSON.stringify(pending)}\n`
    );

    const llmOutput: ReviewOutput = {
      bottleneck: 'Stop',
      peak_moment: '0:02',
      deltas: ['Benchmark numbers beat vague claims'],
      rule_updates: [
        {
          id: 'r-unsupported-e2',
          action: 'add',
          statement: 'Post only at 3am UTC',
          mechanism: 'Speculative timing claim',
          evidence_grade: 'E2',
          status: 'verified'
        },
        {
          id: 'r-supported-e3',
          action: 'add',
          statement: 'Lead with measured latency delta',
          mechanism: 'Concrete delta holds attention',
          evidence_grade: 'E3',
          status: 'verified'
        },
        {
          id: 'r-e1-skip',
          action: 'add',
          statement: 'Test shorter opener',
          mechanism: 'Single sample',
          evidence_grade: 'E1',
          status: 'candidate'
        }
      ],
      anti_pattern_updates: [],
      ab_drafts: ['Try numbered comparison'],
      new_predictions: [],
      five_line_log: '1\n2\n3\n4\n5'
    };

    const fakeLlm: LlmAdapter = {
      id: 'fake-llm',
      kind: 'cli',
      isAvailable: async () => true,
      complete: async () => JSON.stringify(llmOutput)
    };

    let classifyCalls = 0;
    const jevAdapter: DecisionAdapter = {
      id: 'openrouter-jev',
      mode: 'openrouter',
      model: DEFAULT_JEV_MODEL,
      isAvailable: async () => true,
      classify: async (ctx) => {
        classifyCalls++;
        assert.equal(ctx.questions.bottleneck?.type, 'choice');
        assert.ok(ctx.questions.rule_evidence_0);
        assert.ok(ctx.questions.rule_evidence_1);
        assert.equal(ctx.questions.rule_evidence_2, undefined);
        return {
          model: DEFAULT_JEV_MODEL,
          answers: {
            bottleneck: {
              type: 'choice',
              choice: 'Dwell',
              probabilities: { Distribution: 0.1, Stop: 0.2, Dwell: 0.65, Amplify: 0.05 },
              confidence: 0.65
            },
            rule_evidence_0: { type: 'bool', probability: 0.22 },
            rule_evidence_1: { type: 'bool', probability: 0.88 }
          }
        };
      }
    };

    const reviewRes = await runReview({
      stateDir,
      memoryRoot: memRoot,
      lanes: ['x-en'],
      mode: 'auto',
      llmAdapter: fakeLlm,
      decisionAdapter: jevAdapter
    });

    assert.equal(reviewRes.ok, true);
    assert.equal(classifyCalls, 1);
    assert.ok(reviewRes.decisionCrossCheck);
    assert.equal(reviewRes.decisionCrossCheck.checked, true);
    assert.equal(reviewRes.decisionCrossCheck.bottleneckChoice, 'Dwell');
    assert.equal(reviewRes.decisionCrossCheck.bottleneckProbability, 0.65);
    assert.deepEqual(reviewRes.decisionCrossCheck.downgradedRules, ['r-unsupported-e2']);
    assert.ok(reviewRes.decisionCrossCheck.warnings.some((w) => /Dwell/i.test(w)));

    const rulesDoc = readYamlFile<{ rules: PlaybookRule[] }>(
      path.join(stateDir, 'playbook/x-en/rules.yaml'),
      { rules: [] }
    );
    const downgradedRule = rulesDoc.rules.find((r) => r.id === 'r-unsupported-e2');
    const keptRule = rulesDoc.rules.find((r) => r.id === 'r-supported-e3');
    assert.equal(downgradedRule?.evidence_grade, 'E1');
    assert.equal(keptRule?.evidence_grade, 'E3');

    // Only E3 rule should be promoted to lessons (downgraded E1 must not be promoted)
    const lessonsDir = path.join(memRoot, '03_Resources', 'lessons');
    const lessonFiles = fs.existsSync(lessonsDir) ? fs.readdirSync(lessonsDir) : [];
    assert.ok(lessonFiles.some((f) => f.includes('r-supported-e3')));
    assert.equal(lessonFiles.some((f) => f.includes('r-unsupported-e2')), false);

    const calRecords = readJsonl<DecisionCalibrationRecord>(
      path.join(stateDir, 'calibration', 'decisions.jsonl')
    );
    assert.equal(calRecords.length, 3);
    assert.ok(calRecords.some((r) => r.stage === 'review' && r.question_id === 'bottleneck'));

    // Direct crossCheckReviewWithJev returns checked=false cleanly when adapter unavailable
    const skipped = await crossCheckReviewWithJev({}, llmOutput, new NoneDecisionAdapter());
    assert.equal(skipped.checked, false);
    assert.deepEqual(skipped.downgradedRules, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runDraft, runDoctor, and CLI draft/doctor/help integrate Jev decision layer', async () => {
  const origOpenRouterKey = process.env.OPENROUTER_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-jev-cli-'));
  try {
    const paths = resolveCrealoopPaths({ workspace: ws });
    initStateDir(paths.stateDir, ['yt-en']);
    writeYamlFile(path.join(paths.stateDir, 'playbook/yt-en/anti-patterns.yaml'), {
      anti_patterns: [
        {
          id: 'ap-sem-1',
          statement: 'Avoid deceptive urgency framing',
          status: 'locked',
          count: 3,
          last_validated: '2026-12-03'
        }
      ]
    });

    const thumbPath = path.join(ws, 'thumb.png');
    fs.writeFileSync(thumbPath, Buffer.from(TINY_PNG_BASE64, 'base64'));

    const cfg: CrealoopConfig = {
      locale: 'en',
      active_profile: 'default',
      profiles: {
        default: {
          lanes: { 'yt-en': { platform: 'youtube', kpi: 'views' } },
          memory_root: path.join(ws, 'memory'),
          state_dir: paths.stateDir,
          llm: { mode: 'none' },
          decision: {
            mode: 'openrouter',
            model: DEFAULT_JEV_MODEL
          }
        }
      }
    };
    saveConfig(paths.configPath, cfg);

    // 1) runDraft blocks when semantic judge flags anti-pattern >= 0.75
    const blockingAdapter: DecisionAdapter = {
      id: 'openrouter-jev',
      mode: 'openrouter',
      model: DEFAULT_JEV_MODEL,
      isAvailable: async () => true,
      classify: async () => ({
        model: DEFAULT_JEV_MODEL,
        answers: {
          ap_0: { type: 'bool', probability: 0.91 },
          hook_aligned: { type: 'bool', probability: 0.85 },
          demand_grounded: { type: 'bool', probability: 0.9 }
        }
      })
    };

    const blocked = await runDraft({
      stateDir: paths.stateDir,
      lane: 'yt-en',
      platform: 'youtube',
      mode: 'regular',
      hook_text: 'Act within 10 minutes or miss out forever',
      title: 'Act within 10 minutes',
      opening_3s: 'Act within 10 minutes right now',
      hypothesis: 'Urgency drives clicks',
      p10: 100,
      p50: 300,
      p90: 700,
      kill_condition: 'views < 100',
      thumbnailPath: thumbPath,
      decisionAdapter: blockingAdapter
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.blockedBy, 'G-ANTI');
    assert.equal(
      readJsonl<PredictionRecord>(path.join(paths.stateDir, 'ledger/yt-en/predictions.jsonl')).length,
      0
    );
    assert.equal(stateCheck(paths.stateDir, ['yt-en']).ok, true);

    // 1b) runDraft in quick mode caps semantic G-HOOK & G-DEMAND at WARN while G-ANTI still blocks
    const quickStateDir = path.join(ws, 'quick-state');
    initStateDir(quickStateDir, ['yt-en']);
    writeYamlFile(path.join(quickStateDir, 'playbook/yt-en/anti-patterns.yaml'), {
      anti_patterns: [
        {
          id: 'ap-sem-quick',
          statement: 'Avoid deceptive urgency framing',
          status: 'locked',
          count: 3,
          last_validated: '2026-12-03'
        }
      ]
    });
    const quickWarnPass = await runDraft({
      stateDir: quickStateDir,
      lane: 'yt-en',
      platform: 'youtube',
      mode: 'quick',
      hook_text: 'Quick benchmark snippet',
      title: 'Quick benchmark snippet',
      opening_3s: 'Quick benchmark snippet in action',
      decisionAdapter: {
        id: 'openrouter-jev',
        mode: 'openrouter',
        model: DEFAULT_JEV_MODEL,
        isAvailable: async () => true,
        classify: async () => ({
          model: DEFAULT_JEV_MODEL,
          answers: {
            ap_0: { type: 'bool', probability: 0.1 },
            hook_aligned: { type: 'bool', probability: 0.1 },
            demand_grounded: { type: 'bool', probability: 0.1 }
          }
        })
      }
    });
    assert.equal(quickWarnPass.ok, true);
    assert.equal(quickWarnPass.qaResults.find((g) => g.gate === 'G-HOOK')?.status, 'WARN');
    assert.equal(quickWarnPass.qaResults.find((g) => g.gate === 'G-DEMAND')?.status, 'WARN');
    assert.equal(quickWarnPass.qaResults.find((g) => g.gate === 'G-ANTI')?.status, 'PASS');

    const quickAntiBlock = await runDraft({
      stateDir: quickStateDir,
      lane: 'yt-en',
      platform: 'youtube',
      mode: 'quick',
      hook_text: 'Act now or miss out forever',
      decisionAdapter: blockingAdapter
    });
    assert.equal(quickAntiBlock.ok, false);
    assert.equal(quickAntiBlock.blockedBy, 'G-ANTI');

    // 2) runDoctor includes decision check with mode, model, available
    const docReady = await runDoctor({
      workspace: ws,
      decisionAdapter: blockingAdapter,
      json: true
    });
    const decisionCheckReady = docReady.checks.find((c) => c.name === 'decision');
    assert.ok(decisionCheckReady);
    assert.equal(decisionCheckReady.status, 'pass');
    assert.match(decisionCheckReady.detail, /openrouter/);
    assert.match(decisionCheckReady.detail, /jev-latest/);
    assert.match(decisionCheckReady.detail, /available=true/i);

    const docWarn = await runDoctor({ workspace: ws, json: true });
    assert.equal(docWarn.ok, true);
    assert.equal(docWarn.checks.find((c) => c.name === 'decision')?.status, 'warn');

    cfg.profiles.default.decision = {
      mode: 'openrouter',
      model: DEFAULT_JEV_MODEL,
      strict: true
    };
    saveConfig(paths.configPath, cfg);
    const docStrictFail = await runDoctor({ workspace: ws, json: true });
    assert.equal(docStrictFail.ok, false);
    assert.equal(docStrictFail.checks.find((c) => c.name === 'decision')?.status, 'fail');
    assert.equal(await runCli(['doctor', '--workspace', ws, '--json']), 1);
    cfg.profiles.default.decision = { mode: 'openrouter', model: DEFAULT_JEV_MODEL };
    saveConfig(paths.configPath, cfg);

    // 3) CLI --help works and CLI draft --strict-judge fails when OpenRouter key is missing
    assert.equal(await runCli(['--help']), 0);
    const strictExit = await runCli([
      'draft',
      '--workspace',
      ws,
      '--lane',
      'yt-en',
      '--hook',
      'Concrete benchmark walk-through',
      '--title',
      'Concrete benchmark walk-through',
      '--opening',
      'Concrete benchmark walk-through in 3 steps',
      '--hypothesis',
      'Developers watch concise benchmarks',
      '--p10',
      '200',
      '--p50',
      '500',
      '--p90',
      '1200',
      '--kill',
      'views < 150',
      '--thumbnail',
      thumbPath,
      '--strict-judge'
    ]);
    assert.equal(strictExit, 1);

    // Without --strict-judge, CLI draft gracefully falls back with WARN and registers prediction
    const warnExit = await runCli([
      'draft',
      '--workspace',
      ws,
      '--lane',
      'yt-en',
      '--hook',
      'Concrete benchmark walk-through',
      '--title',
      'Concrete benchmark walk-through',
      '--opening',
      'Concrete benchmark walk-through in 3 steps',
      '--hypothesis',
      'Developers watch concise benchmarks',
      '--p10',
      '200',
      '--p50',
      '500',
      '--p90',
      '1200',
      '--kill',
      'views < 150',
      '--thumbnail',
      thumbPath
    ]);
    assert.equal(warnExit, 0);
    assert.equal(
      readJsonl<PredictionRecord>(path.join(paths.stateDir, 'ledger/yt-en/predictions.jsonl')).length,
      1
    );
  } finally {
    if (origOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = origOpenRouterKey;
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('integrations/pi/jev-verifier.ts exports clean Pi extension without personal paths', () => {
  const extPath = path.join(process.cwd(), 'integrations', 'pi', 'jev-verifier.ts');
  assert.equal(fs.existsSync(extPath), true);
  const src = fs.readFileSync(extPath, 'utf8');
  assert.match(src, /@earendil-works\/pi-coding-agent/);
  assert.match(src, /from\s+["']typebox["']/);
  assert.match(src, /~typesafe\/jev-latest/);
  assert.match(src, /typesafe\/jev-1\.14/);
  assert.match(src, /typesafe\/jev-1\.13/);
  assert.match(src, /jev-1\.13-free/);
  assert.match(src, /jev_verify/);
  assert.match(src, /jev-check/);
  assert.doesNotMatch(src, /provider\s*===\s*["']opencode["']/);
});
