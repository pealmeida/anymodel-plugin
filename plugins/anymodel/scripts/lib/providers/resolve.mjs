/**
 * Model spec resolution: turn what the user asked for into what the provider
 * can run right now.
 *
 * Spec forms (always `<provider>/<rest>`):
 *
 *   zai/glm-5.2          exact id       - kept while it exists; replaced when the
 *                                         provider drops or rejects it (see policy)
 *   zai/glm@latest       lineage        - newest release of the "glm" line
 *   zai/glm-5.2@latest   lineage        - same, written from an id you already use
 *   zai/@flagship        tier slot      - best current model of that tier
 *   zai/@fast            tier slot
 *
 * Update policy for exact ids (`ANYMODEL_MODEL_UPDATES`):
 *
 *   heal (default)  replace only when the model was removed or rejected
 *   auto            also move to a newer release of the same line
 *   pin             never substitute; fail if the model is gone
 *
 * Selectors always float. `resolveInCatalog` is pure; `resolveModelSpec` adds
 * the catalog cache and network sync. See ARCHITECTURE.md §4 "Model catalog".
 */
import { blockModel, ensureProviderCatalog, isBlocked, recordSlot, releaseTime, saveCatalog } from "./catalog.mjs";
import { BUILTIN_TIERS, compareVersions, matchLineage, parseModelId, tierOf } from "./lineage.mjs";
import { loadRegistry, resolveModelProvider } from "./registry.mjs";

const POLICIES = new Set(["heal", "auto", "pin"]);
const LATEST_SUFFIX = "@latest";

/** Update policy from the environment; unknown values fall back to "heal". */
export function updatePolicy(env = process.env) {
  const value = String(env.ANYMODEL_MODEL_UPDATES ?? "").trim().toLowerCase();
  return POLICIES.has(value) ? value : "heal";
}

/**
 * Split a model spec into provider and selector.
 * @returns {{ providerId: string, rest: string, kind: "exact"|"lineage"|"tier",
 *   modelId?: string, lineage?: string, tier?: string, hint?: object } | null}
 *   null when the spec has no provider prefix.
 */
export function parseSpec(spec) {
  const text = String(spec ?? "").trim();
  const slash = text.indexOf("/");
  if (slash <= 0) return null;
  const providerId = text.slice(0, slash);
  const rest = text.slice(slash + 1);

  if (rest.startsWith("@")) {
    return { providerId, rest, kind: "tier", tier: rest.slice(1).toLowerCase() };
  }
  if (rest.toLowerCase().endsWith(LATEST_SUFFIX)) {
    const hint = parseModelId(rest.slice(0, -LATEST_SUFFIX.length));
    return { providerId, rest, kind: "lineage", lineage: hint.lineage, hint };
  }
  return { providerId, rest, kind: "exact", modelId: rest, hint: parseModelId(rest) };
}

/** True when the spec is a floating selector (`@tier` or `…@latest`). */
export function isSelector(spec) {
  const parsed = parseSpec(spec);
  return Boolean(parsed) && parsed.kind !== "exact";
}

/** Catalog models as candidates: parsed id + catalog attributes. */
function candidatesOf(entry, now, exclude) {
  const list = [];
  for (const [id, attrs] of Object.entries(entry?.models ?? {})) {
    const parsed = parseModelId(id);
    list.push({
      ...parsed,
      status: attrs.status ?? "active",
      toolCall: attrs.toolCall ?? null,
      released: releaseTime(attrs),
      tier: tierOf(parsed, attrs),
      blocked: isBlocked(entry, id, now) || exclude.has(id)
    });
  }
  return list;
}

/** A model the resolver may pick on its own: drives a tool loop and is not blocked. */
function selectable(candidate) {
  return candidate.chat && candidate.toolCall !== false && !candidate.blocked;
}

/** Newest first within one lineage. */
function compareWithinLineage(a, b) {
  return (
    compareVersions(b.version, a.version) ||
    Number(a.prerelease) - Number(b.prerelease) ||
    Number(Boolean(a.dated)) - Number(Boolean(b.dated)) ||
    (b.released ?? 0) - (a.released ?? 0) ||
    b.size - a.size ||
    a.id.localeCompare(b.id)
  );
}

/** Newest release first across lineages; unknown dates last. */
function compareAcrossLineages(a, b) {
  return (b.released ?? 0) - (a.released ?? 0) || a.id.localeCompare(b.id);
}

/**
 * Pick the best model from a pool: prefer active over deprecated, stable over
 * prerelease, then the newest of each lineage, then the most recent lineage.
 */
function pickBest(pool, { allowPrerelease = false } = {}) {
  let list = pool.filter(selectable);
  if (list.length === 0) return null;

  const active = list.filter((c) => c.status !== "deprecated");
  if (active.length > 0) list = active;
  if (!allowPrerelease) {
    const stable = list.filter((c) => !c.prerelease);
    if (stable.length > 0) list = stable;
  }

  const bestPerLineage = new Map();
  for (const candidate of list) {
    const current = bestPerLineage.get(candidate.lineage);
    if (!current || compareWithinLineage(candidate, current) < 0) {
      bestPerLineage.set(candidate.lineage, candidate);
    }
  }
  return [...bestPerLineage.values()].sort(compareAcrossLineages)[0];
}

/**
 * Best model for a tier slot.
 *
 * Registry rules (`[providers.<id>.tiers] flagship = ["glm", "kimi*"]`) are an
 * ordered list of lineage globs: the first glob with a usable model wins. When
 * no rule matches, built-in tiers fall back to name/price classification, so a
 * slot never dead-ends while the provider has a suitable model.
 */
function pickTier(candidates, tier, provider) {
  const rules = Array.isArray(provider?.tiers?.[tier]) ? provider.tiers[tier] : [];
  for (const pattern of rules) {
    const best = pickBest(candidates.filter((c) => matchLineage(pattern, c.lineage)));
    if (best) return { best, via: `rule "${pattern}"` };
  }
  if (BUILTIN_TIERS.includes(tier)) {
    const best = pickBest(candidates.filter((c) => c.tier === tier && !c.restricted));
    if (best) return { best, via: "classification" };
  }
  return { best: null, via: null };
}

/** Tier names a provider answers to. */
export function knownTiers(provider) {
  return [...new Set([...BUILTIN_TIERS, ...Object.keys(provider?.tiers ?? {})])];
}

function result(parsed, modelId, reason, extra = {}) {
  const requested = `${parsed.providerId}/${parsed.rest}`;
  const resolved = `${parsed.providerId}/${modelId}`;
  return {
    requested,
    resolved,
    providerId: parsed.providerId,
    modelId,
    kind: parsed.kind,
    reason,
    changed: requested !== resolved,
    notice: null,
    ...extra
  };
}

/**
 * Resolve a parsed spec against one provider's catalog entry. Pure.
 *
 * @param {object} args
 * @param {ReturnType<typeof parseSpec>} args.parsed
 * @param {object} args.entry - Catalog entry (`models`, `removed`, `blocked`).
 * @param {object} [args.provider] - Registry definition (for `tiers` rules).
 * @param {"heal"|"auto"|"pin"} [args.policy="heal"]
 * @param {number} [args.now]
 * @param {Iterable<string>} [args.exclude] - Model ids to treat as unavailable.
 * @returns {object} Resolution; throws when a selector cannot be satisfied.
 */
export function resolveInCatalog({ parsed, entry, provider = {}, policy = "heal", now = Date.now(), exclude = [] }) {
  const excluded = new Set(exclude);
  const candidates = candidatesOf(entry, now, excluded);

  if (parsed.kind === "tier") {
    if (!knownTiers(provider).includes(parsed.tier)) {
      throw new Error(
        `Unknown tier "@${parsed.tier}" for provider "${parsed.providerId}". Known tiers: ${knownTiers(provider)
          .map((t) => `@${t}`)
          .join(", ")}.`
      );
    }
    const { best, via } = pickTier(candidates, parsed.tier, provider);
    if (!best) {
      throw new Error(`No usable model for ${parsed.providerId}/@${parsed.tier} in the current catalog.`);
    }
    return result(parsed, best.id, "tier", { tier: parsed.tier, via });
  }

  if (parsed.kind === "lineage") {
    const best = pickBest(
      candidates.filter((c) => c.lineage === parsed.lineage),
      { allowPrerelease: parsed.hint.prerelease }
    );
    if (!best) {
      throw new Error(
        `No usable model in line "${parsed.lineage}" for provider "${parsed.providerId}" in the current catalog.`
      );
    }
    return result(parsed, best.id, "lineage-latest", { lineage: parsed.lineage });
  }

  // Exact id.
  const id = parsed.modelId;
  if (policy === "pin") return result(parsed, id, "exact");

  const current = candidates.find((c) => c.id === id) ?? null;
  const usable = current && !current.blocked;
  const sameLine = candidates.filter((c) => c.lineage === parsed.hint.lineage && c.id !== id);
  const successor = pickBest(sameLine, { allowPrerelease: parsed.hint.prerelease });

  if (usable) {
    const newer =
      successor &&
      (compareVersions(successor.version, current.version) > 0 ||
        (compareVersions(successor.version, current.version) === 0 &&
          (current.status === "deprecated" || (current.prerelease && !successor.prerelease))));
    if (policy === "auto" && newer && successor.status !== "deprecated") {
      return result(parsed, successor.id, "upgraded", { lineage: current.lineage });
    }
    // Deprecated with no successor in its own line: under "auto", move to the
    // same tier before the provider turns it off.
    if (policy === "auto" && current.status === "deprecated" && !newer) {
      const { best } = pickTier(candidates.filter((c) => c.id !== id), current.tier, provider);
      if (best && best.status !== "deprecated") {
        return result(parsed, best.id, "upgraded", { tier: current.tier });
      }
    }
    const out = result(parsed, id, "exact");
    if (current.status === "deprecated") {
      out.notice = newer
        ? `${out.requested} is deprecated by the provider; ${parsed.providerId}/${successor.id} is its successor.`
        : `${out.requested} is deprecated by the provider.`;
    }
    return out;
  }

  // Not usable. Substitute only on evidence: the catalog saw this model
  // disappear, or the provider rejected it. An id the catalog has never seen
  // may simply be unlisted, so it is passed through (except under "auto",
  // where the caller asked to float along the line).
  const removed = Boolean(entry?.removed?.[id]);
  const blocked = Boolean(current?.blocked) || excluded.has(id);
  if (!removed && !blocked) {
    if (policy === "auto" && successor && compareVersions(successor.version, parsed.hint.version) >= 0) {
      return result(parsed, successor.id, "upgraded", { lineage: parsed.hint.lineage });
    }
    return result(parsed, id, "exact");
  }

  const reason = removed ? "replaced-removed" : "replaced-blocked";
  if (successor) return result(parsed, successor.id, reason, { lineage: parsed.hint.lineage });

  // An id the catalog never listed (often a typo) that the provider rejected
  // may only move within its own line. Jumping to an unrelated line of the
  // same tier would run a different model while the call reports success.
  if (!current && !removed) {
    const out = result(parsed, id, "exact");
    out.notice = `${out.requested} is not in the provider's catalog and has no release in the same line; not substituted.`;
    return out;
  }

  // No sibling left in the line: fall back to the same tier.
  const tier = tierOf(parsed.hint, entry?.removed?.[id] ?? entry?.models?.[id] ?? {});
  const { best } = pickTier(candidates.filter((c) => c.id !== id), tier, provider);
  if (best) return result(parsed, best.id, reason, { tier });

  const out = result(parsed, id, "exact");
  out.notice = `${out.requested} is no longer available and no same-tier replacement was found.`;
  return out;
}

function describe(resolution) {
  switch (resolution.reason) {
    case "tier":
      return `${resolution.requested} -> ${resolution.resolved} (${resolution.via})`;
    case "lineage-latest":
      return `${resolution.requested} -> ${resolution.resolved} (newest "${resolution.lineage}")`;
    case "upgraded":
      return resolution.lineage
        ? `${resolution.requested} -> ${resolution.resolved} (newer release of the same line)`
        : `${resolution.requested} is deprecated -> ${resolution.resolved} (same tier)`;
    case "replaced-removed":
      return `${resolution.requested} was removed by the provider -> ${resolution.resolved}`;
    case "replaced-blocked":
      return `${resolution.requested} was rejected by the provider -> ${resolution.resolved}`;
    default:
      return null;
  }
}

function passthrough(spec) {
  const text = spec === null || spec === undefined ? null : String(spec).trim() || null;
  return {
    requested: text,
    resolved: text,
    providerId: null,
    modelId: null,
    kind: "passthrough",
    reason: "passthrough",
    changed: false,
    notice: null
  };
}

/**
 * Resolve a model spec using the cached catalog, syncing it when stale.
 *
 * Specs without a registry provider prefix (engine-native models, bridge test
 * routes) pass through untouched. Exact ids also pass through when there is no
 * catalog to consult (no key, offline, first run failed). Selectors need a
 * catalog and throw when none is available.
 *
 * @param {string|null} spec
 * @param {object} [opts]
 * @param {object} [opts.env=process.env]
 * @param {object} [opts.registry]
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {number} [opts.now]
 * @param {Iterable<string>} [opts.exclude] - Model ids to avoid (self-heal retry).
 * @param {boolean} [opts.refresh=false] - Force a catalog sync first.
 * @returns {Promise<object>} Resolution (`requested`, `resolved`, `reason`, `changed`, `notice`).
 */
export async function resolveModelSpec(spec, opts = {}) {
  const env = opts.env ?? process.env;
  const registry = opts.registry ?? loadRegistry();
  const now = opts.now ?? Date.now();

  const target = resolveModelProvider(spec, registry);
  const parsed = target ? parseSpec(spec) : null;
  if (!parsed || !parsed.rest) return passthrough(spec);

  const policy = updatePolicy(env);
  if (parsed.kind === "exact" && policy === "pin") return result(parsed, parsed.modelId, "exact");

  const { entry, catalog, error } = await ensureProviderCatalog(parsed.providerId, target.provider, {
    env,
    now,
    fetchImpl: opts.fetchImpl,
    force: Boolean(opts.refresh)
  });

  if (!entry) {
    if (parsed.kind === "exact") return result(parsed, parsed.modelId, "exact");
    throw new Error(
      `Cannot resolve ${parsed.providerId}/${parsed.rest}: no model catalog for provider "${parsed.providerId}"` +
        (error ? ` (${error})` : "") +
        `. Run \`anymodel models\` with ${target.provider.env_key} set.`
    );
  }

  const resolution = resolveInCatalog({
    parsed,
    entry,
    provider: target.provider,
    policy,
    now,
    exclude: opts.exclude ?? []
  });
  resolution.notice = describe(resolution) ?? resolution.notice;

  if (parsed.kind === "tier" && recordSlot(catalog, parsed.providerId, parsed.tier, resolution.modelId, now)) {
    saveCatalog(catalog, env);
  }
  return resolution;
}

const UNAVAILABLE_PATTERN =
  /model_not_found|no such model|unknown model|invalid model|model[^\n]{0,80}?(not found|not exist|n't exist|unknown|not supported|unsupported|not available|unavailable|deprecated|decommissioned|no longer|retired|not allowed|no access)/i;

/**
 * True when an upstream error says the *model* is the problem (gone, renamed,
 * not on this plan), as opposed to auth, rate limits, or a bad request.
 */
export function isModelUnavailableError(status, bodyText = "") {
  if (status === 404 || status === 410) return true;
  if ([400, 403, 422].includes(status)) return UNAVAILABLE_PATTERN.test(String(bodyText));
  return false;
}

/**
 * Find a replacement after the provider rejected `modelId` at call time.
 * Returns null when the policy forbids substitution or nothing else fits.
 * The caller blocks the rejected model with {@link confirmReplacement} only
 * after the replacement actually works, so a broken endpoint or key never
 * poisons the catalog.
 */
export async function findReplacement(spec, modelId, opts = {}) {
  const env = opts.env ?? process.env;
  if (updatePolicy(env) === "pin") return null;
  try {
    const resolution = await resolveModelSpec(spec, {
      ...opts,
      refresh: true,
      exclude: [...(opts.exclude ?? []), modelId]
    });
    return resolution.modelId && resolution.modelId !== modelId ? resolution : null;
  } catch {
    return null;
  }
}

/** Record that `modelId` was rejected and a replacement succeeded in its place. */
export function confirmReplacement(providerId, modelId, reason, opts = {}) {
  return blockModel(providerId, modelId, reason, opts);
}
