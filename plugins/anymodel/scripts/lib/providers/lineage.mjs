/**
 * Model-id classification: lineage, version, and tier.
 *
 * Providers publish flat lists of model ids with no notion of "this replaces
 * that". This module derives that structure from the id alone so the resolver
 * can follow a model line across releases without hand-maintained tables:
 *
 *   glm-5.2, glm-5.3, glm-5.4      -> lineage "glm"        (versions 5.2 < 5.3 < 5.4)
 *   glm-5.3-flash                  -> lineage "glm-flash"  (tier "fast")
 *   kimi-k3.1-pro                  -> lineage "kimi-pro"   (version 3.1)
 *   gpt-oss:120b                   -> lineage "gpt-oss"    (size 120e9)
 *   deepseek-v4-pro:0813           -> lineage "deepseek-pro" (version 4, dated build)
 *
 * The lineage key is the id with every version, size, date, and prerelease
 * marker removed. Two ids with the same key are releases of the same line.
 * Pure functions, no I/O. See ARCHITECTURE.md §4 "Model catalog".
 */

/** Tokens that mark an unstable release channel (kept out of the lineage key). */
const PRERELEASE_WORDS = new Set([
  "preview", "exp", "experimental", "alpha", "beta", "rc", "nightly", "canary"
]);

/** Tokens that mark a small/cheap variant of a line. */
const FAST_WORDS = new Set([
  "flash", "flashx", "mini", "nano", "lite", "air", "airx", "small", "tiny",
  "haiku", "instant", "lightning", "micro"
]);

/** Tokens that mark a model that cannot drive a chat/tool loop. */
const NON_CHAT_WORDS = new Set([
  "embed", "embedding", "embeddings", "rerank", "reranker", "tts", "whisper",
  "asr", "ocr", "image", "imagen", "video", "audio", "speech", "guard",
  "moderation"
]);

/** Tokens that mark a restricted billing/access channel (stay in the key). */
const RESTRICTED_WORDS = new Set(["free", "contributor"]);

/** Tokens that carry no identity. */
const NOISE_WORDS = new Set(["latest", "cloud"]);

const SIZE_UNITS = { k: 1e3, m: 1e6, b: 1e9, t: 1e12 };

/** Built-in tier names understood without registry rules. */
export const BUILTIN_TIERS = Object.freeze(["flagship", "fast"]);

/** Input price (USD per million tokens) at or below which a model counts as "fast". */
export const FAST_COST_CEILING = 0.25;

/**
 * Parse a provider model id into its lineage key and ordering attributes.
 *
 * @param {string} id - Model id exactly as the provider lists it.
 * @returns {{
 *   id: string, lineage: string, version: number[], prerelease: boolean,
 *   dated: string|null, size: number, tier: "flagship"|"fast",
 *   chat: boolean, restricted: boolean
 * }}
 */
export function parseModelId(id) {
  const raw = String(id ?? "").trim();
  const lower = raw.toLowerCase();
  const lastSlash = lower.lastIndexOf("/");
  const org = lastSlash > 0 ? lower.slice(0, lastSlash) : "";
  const name = lastSlash > 0 ? lower.slice(lastSlash + 1) : lower;

  const key = [];
  const version = [];
  let prerelease = false;
  let dated = null;
  let size = 0;

  for (const token of name.split(/[-_:\s]+/).filter(Boolean)) {
    if (NOISE_WORDS.has(token)) continue;

    if (PRERELEASE_WORDS.has(token)) {
      prerelease = true;
      continue;
    }

    // Date stamps: 0813, 250929, 20250929.
    if (/^\d{4}$|^\d{6}$|^\d{8}$/.test(token)) {
      dated = token;
      continue;
    }

    // Parameter count / context size: 120b, 128k, 1t.
    const sized = token.match(/^(\d+(?:\.\d+)?)([kmbt])$/);
    if (sized) {
      size = Math.max(size, Number.parseFloat(sized[1]) * SIZE_UNITS[sized[2]]);
      continue;
    }

    // Version-bearing token: 5.2, qwen3.8, k3.1, v4, 4.6v, 4o.
    const versioned = token.match(/^([a-z]*)(\d+(?:\.\d+)*)([a-z]*)$/);
    if (versioned) {
      const [, prefix, numbers, suffix] = versioned;
      for (const part of numbers.split(".")) version.push(Number.parseInt(part, 10));
      // A single letter glued to a version ("k3", "v4", "m3") is version
      // decoration unless it is the whole name ("o3").
      if (prefix && !(prefix.length === 1 && key.length > 0)) key.push(prefix);
      if (suffix) key.push(suffix);
      continue;
    }

    key.push(token);
  }

  const lineageName = key.length > 0 ? key.join("-") : name;
  return {
    id: raw,
    lineage: org ? `${org}/${lineageName}` : lineageName,
    version,
    prerelease,
    dated,
    size,
    tier: key.some((token) => FAST_WORDS.has(token)) ? "fast" : "flagship",
    chat: !key.some((token) => NON_CHAT_WORDS.has(token)),
    restricted: key.some((token) => RESTRICTED_WORDS.has(token))
  };
}

/**
 * Compare two version arrays numerically, component by component.
 * A shorter array that is a prefix of the other is the older one (5 < 5.1).
 * @returns {number} negative when a < b, positive when a > b, 0 when equal.
 */
export function compareVersions(a = [], b = []) {
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    if (a[i] === undefined) return -1;
    if (b[i] === undefined) return 1;
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/**
 * Tier of a model: the name decides first, then the price when it is known.
 * @param {{ tier: string }} parsed - Result of {@link parseModelId}.
 * @param {{ cost?: number|null }} [attrs] - Catalog attributes (input USD / Mtok).
 */
export function tierOf(parsed, attrs = {}) {
  if (parsed.tier === "fast") return "fast";
  const cost = attrs.cost;
  if (typeof cost === "number" && cost > 0 && cost <= FAST_COST_CEILING) return "fast";
  return "flagship";
}

/**
 * Match a lineage key against a glob ("kimi*", "glm", "*-flash").
 * Only `*` is special. Matching is case-insensitive.
 */
export function matchLineage(pattern, lineage) {
  const escaped = String(pattern)
    .toLowerCase()
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${escaped}$`).test(String(lineage).toLowerCase());
}
