/**
 * Engine registry.
 *
 * Maps a stable engine id to its adapter module (`codex.mjs`, `claude.mjs`, `direct.mjs`, …).
 * Modules are imported lazily on first use so that an unimplemented or broken adapter never
 * blocks startup, and so `listEngines()` can report availability without importing anything.
 *
 * See ARCHITECTURE.md section 3. No external dependencies — Node's dynamic `import()` is the
 * only mechanism used.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { pathToFileURL } from "node:url";
import fs from "node:fs";

/**
 * Engine id → adapter module filename (relative to this file).
 *
 * Order is significant: it is the order returned by {@link listEngines}. Add new engines here.
 */
const ENGINE_MODULES = {
  codex: "codex.mjs",
  claude: "claude.mjs",
  direct: "direct.mjs"
};

const ENGINE_IDS = Object.freeze(Object.keys(ENGINE_MODULES));

/** Cache of already-imported adapter modules, keyed by engine id. */
const moduleCache = new Map();

/**
 * Resolve the absolute path of an engine's adapter module.
 * @param {string} id - Engine id.
 * @returns {string} Absolute filesystem path to the adapter `.mjs`.
 */
function modulePathFor(id) {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), ENGINE_MODULES[id]);
}

/**
 * Check whether an engine's adapter module file exists on disk.
 *
 * @param {string} id - Engine id.
 * @returns {boolean} `true` when the adapter file is present.
 */
function moduleExists(id) {
  try {
    return fs.existsSync(modulePathFor(id));
  } catch {
    return false;
  }
}

/**
 * Convert a native filesystem path to a `file://` URL safe for dynamic `import()`.
 * @param {string} filePath - Absolute path.
 * @returns {string} `file://` URL string.
 */
function toFileUrl(filePath) {
  return pathToFileURL(filePath).href;
}

/**
 * Lazily load an engine adapter by id.
 *
 * Imports the adapter module on first request and caches it. Throws a clear error when:
 *   - the id is unknown, or
 *   - the adapter module file does not exist yet.
 *
 * @param {string} id - Engine id (e.g. `"codex"`, `"claude"`, `"direct"`).
 * @returns {Promise<{ default: object }>} The imported adapter module. Callers are expected to
 *   use the module's default export as the {@link Engine} implementation.
 * @throws {Error} `'unknown engine: <id>'` when the id is not registered.
 * @throws {Error} `'engine not implemented: <id> (<path>)'` when the adapter file is missing.
 */
export async function getEngine(id) {
  if (!ENGINE_MODULES.hasOwnProperty(id)) {
    throw new Error(`unknown engine: ${id}`);
  }

  const cached = moduleCache.get(id);
  if (cached) {
    return cached;
  }

  const modulePath = modulePathFor(id);
  if (!moduleExists(id)) {
    throw new Error(`engine not implemented: ${id} (${modulePath})`);
  }

  const imported = await import(toFileUrl(modulePath));
  moduleCache.set(id, imported);
  return imported;
}

/**
 * List all registered engines with their availability.
 *
 * Availability reflects only whether the adapter module file is present — it does not probe
 * the underlying binary or auth state. Use the adapter's `detect()` / `auth()` methods for
 * runtime readiness. No module is imported by this call.
 *
 * @returns {Array<{ id: string, available: boolean }>} One entry per registered engine, in
 *   registration order.
 */
export function listEngines() {
  return ENGINE_IDS.map((id) => ({ id, available: moduleExists(id) }));
}

/**
 * The immutable, ordered list of registered engine ids.
 * @returns {readonly string[]}
 */
export function engineIds() {
  return ENGINE_IDS;
}

/**
 * Resolve the requested `--model` against the provider catalog before any
 * engine sees it: tier/lineage selectors become a concrete id, and an exact id
 * the provider has dropped is replaced by its same-line/same-tier successor
 * (providers/resolve.mjs). Engine-native model names pass through untouched.
 *
 * @returns {Promise<{ resolution: object|null, error: string|null }>}
 */
async function resolveRequestedModel(options, engineId) {
  if (!options.model) return { resolution: null, error: null };
  const { resolveModelSpec } = await import("../providers/resolve.mjs");
  try {
    const resolution = await resolveModelSpec(String(options.model));
    if (resolution.notice) process.stderr.write(`[${engineId}] model: ${resolution.notice}\n`);
    return { resolution, error: null };
  } catch (error) {
    return { resolution: null, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Fields describing which model ran, for command result payloads. `model` is
 * the model that actually ran; `requestedModel` and `modelResolution` appear
 * only when that differs from what was asked for. `ranModel` is set by engines
 * that switched model during the turn (provider rejected the first choice).
 */
function modelFields(options, resolution, ranModel = null) {
  const requested = options.model ? String(options.model) : null;
  const resolved = resolution?.resolved ?? requested;
  const model = ranModel ?? resolved;
  if (model === requested) return { model };
  const modelResolution = model !== resolved ? "replaced-unavailable" : resolution.reason;
  return { model, requestedModel: requested, modelResolution };
}

/**
 * Dispatch a turn command from the companion CLI to an engine adapter.
 *
 * Engine selection: explicit `--engine`, else "codex" (the only engine that can
 * route registry-prefixed bridge models). Sandbox: `--write` maps to
 * workspace-write, default read-only. Progress events stream to stderr.
 *
 * @param {{ command: string, cwd: string, options: object, prompt: string }} input
 */
export async function dispatchTurn(input) {
  const { command, cwd, options = {}, prompt = "" } = input;

  const KNOWN = new Set(["delegate", "review", "adversarial-review"]);
  if (!KNOWN.has(command)) {
    return {
      ok: false,
      command,
      status: "not_implemented",
      message: `${command} is not wired to engines yet.`
    };
  }
  if (command === "delegate" && !prompt.trim()) {
    return { ok: false, command, status: "error", message: "A prompt is required for delegate." };
  }

  const engineId = options.engine ? String(options.engine) : "codex";
  const module = await getEngine(engineId);
  const engine = module.default ?? module;

  const onEvent = (update) => {
    const message = typeof update === "string" ? update : update?.message;
    if (message) process.stderr.write(`[${engineId}] ${message}\n`);
  };

  const { resolution, error: resolveError } = await resolveRequestedModel(options, engineId);
  if (resolveError) {
    return { ok: false, command, engine: engineId, model: String(options.model), status: "error", message: resolveError };
  }

  if (command === "review" || command === "adversarial-review") {
    return runReviewCommand({ command, cwd, options, prompt, engineId, engine, onEvent, resolution });
  }

  const result = await engine.startTurn(
    {
      cwd,
      prompt,
      model: resolution?.resolved ?? null,
      effort: options.effort ? String(options.effort) : null,
      sandbox: options.write ? "workspace-write" : "read-only",
      resumeThreadRef: options.resume ? String(options.resume) : null,
      bridge: options.bridge ? String(options.bridge) : null
    },
    onEvent
  );

  return {
    ok: result.status === "completed",
    command,
    engine: engineId,
    ...modelFields(options, resolution, result.model ?? null),
    status: result.status,
    finalMessage: result.finalMessage,
    threadRef: result.threadRef,
    touchedFiles: result.touchedFiles
  };
}

/**
 * Review dispatch (ARCHITECTURE.md §5):
 * - `review` + engine with nativeReview and no focus text -> built-in reviewer.
 * - everything else -> portable schema review (adversarial template + JSON
 *   schema, read-only sandbox). Focus text only applies to adversarial-review.
 */
async function runReviewCommand({ command, cwd, options, prompt, engineId, engine, onEvent, resolution }) {
  const { buildSchemaReview, parseReviewOutput, resolveTarget, toNativeReviewTarget } = await import(
    "../review.mjs"
  );

  const focusText = command === "adversarial-review" ? prompt.trim() : "";
  if (command === "review" && prompt.trim()) {
    return {
      ok: false,
      command,
      status: "error",
      message: "`review` does not take focus text; use adversarial-review for steerable reviews."
    };
  }

  const target = resolveTarget(cwd, { base: options.base, scope: options.scope });
  const model = resolution?.resolved ?? null;
  const modelInfo = modelFields(options, resolution);
  const capabilities = engine.capabilities?.() ?? {};

  if (command === "review" && capabilities.nativeReview && typeof engine.startReview === "function") {
    const nativeTarget = toNativeReviewTarget(target);
    if (!nativeTarget) {
      return { ok: false, command, status: "error", message: `Unsupported review target: ${target.label}` };
    }
    const result = await engine.startReview(
      { cwd, nativeTarget, model, bridge: options.bridge ? String(options.bridge) : null },
      onEvent
    );
    return {
      ok: result.status === "completed",
      command,
      engine: engineId,
      ...modelInfo,
      status: result.status,
      targetLabel: target.label,
      review: result.finalMessage,
      threadRef: result.threadRef
    };
  }

  // Portable schema review. Engines without native outputSchema support get the
  // schema contract inlined into the prompt.
  const inlineSchema = engineId !== "codex";
  const { prompt: reviewPrompt, outputSchema } = buildSchemaReview(cwd, target, {
    focusText,
    reviewKind: command === "review" ? "Review" : "Adversarial Review",
    inlineSchema
  });

  const result = await engine.startTurn(
    {
      cwd,
      prompt: reviewPrompt,
      model,
      sandbox: "read-only",
      outputSchema,
      bridge: options.bridge ? String(options.bridge) : null
    },
    onEvent
  );
  const parsed = parseReviewOutput(result.finalMessage, {
    status: result.exitStatus,
    failureMessage: result.stderr
  });

  return {
    ok: result.status === "completed",
    command,
    engine: engineId,
    ...modelInfo,
    status: result.status,
    targetLabel: target.label,
    review: parsed.parsed ?? null,
    parseError: parsed.parseError ?? null,
    rawOutput: parsed.parsed ? null : parsed.rawOutput,
    threadRef: result.threadRef
  };
}
