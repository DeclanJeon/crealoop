import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const JEV_MODEL_CANDIDATES: ReadonlyArray<readonly [provider: string, id: string]> = [
  ["openrouter", "~typesafe/jev-latest"],
  ["openrouter", "typesafe/jev-1.14"],
  ["openrouter", "typesafe/jev-1.13"],
  ["opencode", "jev-1.13-free"],
];

const MAX_IMAGE_ATTACHMENTS = 4;

type TriVerdict = true | false | "uncertain";

interface ClassifierModelRef {
  provider: string;
  id: string;
  input?: readonly string[];
}

function toTriVerdict(probability: number): TriVerdict {
  if (!Number.isFinite(probability)) return "uncertain";
  if (probability >= 0.7) return true;
  if (probability <= 0.3) return false;
  return "uncertain";
}

function detectPngOrJpegMime(filePath: string, buf: Buffer): "image/png" | "image/jpeg" | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  return null;
}

function loadJevImages(
  imagePaths: readonly string[] | undefined,
  cwd: string
): Array<{ type: "image"; data: string; mimeType: "image/png" | "image/jpeg" }> {
  if (!imagePaths || imagePaths.length === 0) return [];
  if (imagePaths.length > MAX_IMAGE_ATTACHMENTS) {
    throw new Error(`jev_verify accepts at most ${MAX_IMAGE_ATTACHMENTS} image paths, got ${imagePaths.length}`);
  }
  return imagePaths.map((rawPath) => {
    const resolved = path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      throw new Error(`Image file not found: ${rawPath}`);
    }
    const buf = fs.readFileSync(resolved);
    const mimeType = detectPngOrJpegMime(resolved, buf);
    if (!mimeType) {
      throw new Error(`Unsupported image format (expected PNG or JPEG): ${rawPath}`);
    }
    return {
      type: "image",
      data: buf.toString("base64"),
      mimeType,
    };
  });
}

async function resolveJevClassifierModel(
  ctx: ExtensionContext,
  requestedModelId?: string
) {
  const available = await ctx.modelRegistry.getAvailableOfType("classifier");
  const allModels = ctx.modelRegistry.getModelsOfType("classifier");

  if (requestedModelId && requestedModelId.trim().length > 0) {
    const needle = requestedModelId.trim();
    const fromAvailable = available.find(
      (m) => m.id === needle || `${m.provider}/${m.id}` === needle
    );
    if (fromAvailable) return fromAvailable;

    const fromAll = allModels.find(
      (m) => m.id === needle || `${m.provider}/${m.id}` === needle
    );
    if (
      fromAll &&
      (ctx.modelRegistry.hasConfiguredAuth(fromAll as never) || fromAll.provider === "opencode")
    ) {
      return fromAll;
    }
    return undefined;
  }

  for (const [provider, id] of JEV_MODEL_CANDIDATES) {
    const match = available.find((m) => m.provider === provider && m.id === id);
    if (match) return match;
  }

  for (const [provider, id] of JEV_MODEL_CANDIDATES) {
    const candidate = ctx.modelRegistry.findOfType("classifier", provider, id);
    if (!candidate) continue;
    if (ctx.modelRegistry.hasConfiguredAuth(candidate as never) || provider === "opencode") {
      return candidate;
    }
  }

  return undefined;
}

const JevQuestionSchema = Type.Object({
  id: Type.String({ description: "Unique question identifier" }),
  type: Type.Optional(
    Type.Union([Type.Literal("bool"), Type.Literal("choice")], {
      description: "Question kind ('bool' or 'choice', defaults to 'bool')",
    })
  ),
  instructions: Type.String({ description: "Verification prompt for Jev" }),
  criteria: Type.Optional(
    Type.Record(Type.String(), Type.String(), {
      description: "For bool: { true, false }. For choice: { label: criterion }.",
    })
  ),
});

const JevVerifyParameters = Type.Object({
  state: Type.Record(Type.String(), Type.Unknown(), {
    description: "Structured JSON state to classify",
  }),
  questions: Type.Array(JevQuestionSchema, {
    minItems: 1,
    description: "One or more bool/choice verification questions",
  }),
  images: Type.Optional(
    Type.Array(Type.String(), {
      maxItems: MAX_IMAGE_ATTACHMENTS,
      description: "Optional list of up to 4 PNG/JPEG image file paths",
    })
  ),
  model_id: Type.Optional(
    Type.String({
      description: "Optional classifier model ID override (e.g. ~typesafe/jev-latest)",
    })
  ),
});

function toWireQuestions(
  questions: ReadonlyArray<{
    id: string;
    type?: "bool" | "choice";
    instructions: string;
    criteria?: Record<string, string>;
  }>
) {
  const mapped: Record<
    string,
    | { type: "bool"; instructions: string; criteria: { true: string; false: string } }
    | { type: "choice"; instructions: string; criteria: Record<string, string> }
  > = {};

  for (const q of questions) {
    if (q.type === "choice") {
      mapped[q.id] = {
        type: "choice",
        instructions: q.instructions,
        criteria: q.criteria ?? { true: "Supported", false: "Unsupported" },
      };
    } else {
      mapped[q.id] = {
        type: "bool",
        instructions: q.instructions,
        criteria: {
          true: q.criteria?.true ?? "The statement is true and supported by the state.",
          false: q.criteria?.false ?? "The statement is false, violated, or unsupported.",
        },
      };
    }
  }
  return mapped;
}

function summarizeClassifierAnswers(
  result: Awaited<ReturnType<ExtensionContext["modelRegistry"]["classify"]>>,
  resolvedModel: ClassifierModelRef
) {
  const answers = Object.entries(result.answers).map(([id, ans]) => {
    if (ans.type === "bool") {
      return {
        id,
        type: "bool" as const,
        probability: ans.probability,
        verdict: toTriVerdict(ans.probability),
      };
    }
    if (ans.type === "choice") {
      const prob = ans.probabilities[ans.choice] ?? ans.confidence;
      return {
        id,
        type: "choice" as const,
        choice: ans.choice,
        probability: prob,
        probabilities: ans.probabilities,
        confidence: ans.confidence,
        verdict: toTriVerdict(prob),
      };
    }
    return {
      id,
      type: ans.type,
      probability: ans.score,
      verdict: toTriVerdict(ans.score),
    };
  });

  const primary = answers[0];
  const usage = result.usage
    ? {
        input: result.usage.input,
        output: result.usage.output,
        totalTokens: result.usage.totalTokens,
        cost: result.usage.cost.total,
      }
    : null;
  return {
    probability: primary?.probability ?? null,
    verdict: primary?.verdict ?? ("uncertain" as TriVerdict),
    model: `${resolvedModel.provider}/${resolvedModel.id}`,
    usage,
    answers,
  };
}

/**
 * Pi Coding Agent extension exposing calibrated Jev verification via `jev_verify`
 * and the `/jev-check <claim>` slash command.
 */
export default function jevVerifierExtension(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "jev_verify",
    label: "Jev Verifier",
    description:
      "Run calibrated probability classification with Jev over structured state, batched bool/choice questions, and optional PNG/JPEG images.",
    promptSnippet: "Verify claims, hypotheses, or multimodal hooks with calibrated Jev probabilities.",
    parameters: JevVerifyParameters,
    annotations: {
      readOnlyHint: true,
      openWorldHint: true,
    },
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const model = await resolveJevClassifierModel(ctx, params.model_id);
      if (!model) {
        return {
          content: [
            {
              type: "text",
              text:
                "No Jev classifier model available. Configure OpenRouter (`~typesafe/jev-latest`, `typesafe/jev-1.14`, `typesafe/jev-1.13`) or OpenCode (`jev-1.13-free`) auth in Pi.",
            },
          ],
          details: { error: "no_jev_model" },
          isError: true,
        };
      }

      let images: Array<{ type: "image"; data: string; mimeType: "image/png" | "image/jpeg" }> = [];
      try {
        images = loadJevImages(params.images, ctx.cwd);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: msg }],
          details: { error: msg },
          isError: true,
        };
      }

      if (images.length > 0 && !model.input.includes("image")) {
        const msg = `Selected classifier ${model.provider}/${model.id} does not accept image inputs.`;
        return {
          content: [{ type: "text", text: msg }],
          details: { error: msg, model: `${model.provider}/${model.id}` },
          isError: true,
        };
      }

      const result = await ctx.modelRegistry.classify(
        model,
        {
          state: params.state as never,
          ...(images.length > 0 ? { images } : {}),
          questions: toWireQuestions(params.questions),
        },
        { signal }
      );

      if (result.stopReason !== "stop") {
        const msg = `Jev verification failed (${result.stopReason}): ${result.errorMessage ?? "unknown error"}`;
        return {
          content: [{ type: "text", text: msg }],
          details: { error: msg, model: `${model.provider}/${model.id}` },
          isError: true,
        };
      }

      const summary = summarizeClassifierAnswers(result, model);
      return {
        content: [{ type: "text", text: JSON.stringify(summary, null, 2) }],
        details: summary,
        structuredContent: summary as never,
      };
    },
  });

  pi.registerCommand("jev-check", {
    description: "Verify a claim with calibrated Jev probability (/jev-check <claim>)",
    handler: async (args, ctx) => {
      const claim = args.trim();
      if (!claim) {
        if (ctx.hasUI) {
          ctx.ui.notify("Usage: /jev-check <claim>", "warning");
        }
        return;
      }

      const model = await resolveJevClassifierModel(ctx);
      if (!model) {
        const msg =
          "No Jev classifier available. Run `pi auth login openrouter` or configure OpenCode.";
        if (ctx.hasUI) {
          ctx.ui.notify(msg, "error");
        } else {
          pi.sendMessage({ customType: "jev-check", content: msg, display: true });
        }
        return;
      }

      const result = await ctx.modelRegistry.classify(model, {
        state: {
          claim,
          ...(ctx.cwd ? { project: path.basename(ctx.cwd) } : {}),
        },
        questions: {
          claim_supported: {
            type: "bool",
            instructions:
              "Is the stated claim factually plausible, internally consistent, and well-grounded?",
            criteria: {
              true: "The claim is accurate, concrete, and logically consistent.",
              false: "The claim is false, ungrounded, or misleading.",
            },
          },
        },
      });

      if (result.stopReason !== "stop") {
        const errMsg = `Jev check failed (${result.stopReason}): ${result.errorMessage ?? "unknown error"}`;
        if (ctx.hasUI) {
          ctx.ui.notify(errMsg, "error");
        } else {
          pi.sendMessage({ customType: "jev-check", content: errMsg, display: true });
        }
        return;
      }

      const summary = summarizeClassifierAnswers(result, model);
      const pct =
        typeof summary.probability === "number"
          ? `${(summary.probability * 100).toFixed(1)}%`
          : "N/A";
      const report = `Jev [${summary.model}] verdict=${String(summary.verdict)} (p=${pct})`;
      if (ctx.hasUI) {
        ctx.ui.notify(report, "info");
      } else {
        pi.sendMessage({ customType: "jev-check", content: report, display: true });
      }
    },
  });
}
