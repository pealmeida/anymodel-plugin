/**
 * Model catalog: per-provider discovery with a local cache and a change log.
 *
 * `syncProvider` asks a provider's `/models` endpoint what the configured key
 * can invoke, enriches the answer with public metadata (release date, status,
 * tool support, price) when available, diffs it against the previous snapshot,
 * and records what was added, removed, deprecated, or restored.
 *
 * The provider's own list is the source of truth for availability. Metadata is
 * optional enrichment and never adds or removes a model. Everything degrades
 * to the last good snapshot when the network or the key is missing.
 *
 * No external dependencies. See ARCHITECTURE.md §4 "Model catalog".
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { listProviderModels } from "./probe.mjs";

const CATALOG_VERSION = 1;
const CATALOG_FILE = "catalog.json";
const MAX_EVENTS = 200;

const DEFAULT_TTL_SECONDS = 6 * 60 * 60;
const DEFAULT_BLOCK_SECONDS = 6 * 60 * 60;
const METADATA_TTL_SECONDS = 24 * 60 * 60;
const METADATA_RETRY_SECONDS = 60 * 60;
const RETRY_BACKOFF_SECONDS = 5 * 60;
const DEFAULT_METADATA_URL = "https://models.dev/api.json";

/** A sync that loses more than this share of known models is treated as a bad response. */
const MASS_REMOVAL_RATIO = 0.5;
const MASS_REMOVAL_MIN_KNOWN = 4;

function emptyCatalog() {
  return { version: CATALOG_VERSION, providers: {}, metadata: {}, events: [] };
}

function toIso(now) {
  return new Date(now).toISOString();
}

function secondsSince(iso, now) {
  const then = Date.parse(iso ?? "");
  return Number.isFinite(then) ? (now - then) / 1000 : Number.POSITIVE_INFINITY;
}

function positiveNumber(value, fallback) {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/** Catalog freshness window in seconds (`ANYMODEL_CATALOG_TTL`, default 6h). */
export function catalogTtlSeconds(env = process.env) {
  return positiveNumber(env.ANYMODEL_CATALOG_TTL, DEFAULT_TTL_SECONDS);
}

/** How long a model rejected at runtime stays out of selection (`ANYMODEL_BLOCK_TTL`, default 6h). */
export function blockTtlSeconds(env = process.env) {
  return positiveNumber(env.ANYMODEL_BLOCK_TTL, DEFAULT_BLOCK_SECONDS);
}

/**
 * Directory holding the catalog cache.
 * `ANYMODEL_CACHE_DIR` > `$CLAUDE_PLUGIN_DATA/catalog` > `$XDG_CACHE_HOME/anymodel` > `~/.cache/anymodel`.
 */
export function resolveCacheDir(env = process.env) {
  if (env.ANYMODEL_CACHE_DIR) return env.ANYMODEL_CACHE_DIR;
  if (env.CLAUDE_PLUGIN_DATA) return path.join(env.CLAUDE_PLUGIN_DATA, "catalog");
  if (env.XDG_CACHE_HOME) return path.join(env.XDG_CACHE_HOME, "anymodel");
  return path.join(os.homedir(), ".cache", "anymodel");
}

export function catalogPath(env = process.env) {
  return path.join(resolveCacheDir(env), CATALOG_FILE);
}

/** Load the cached catalog; a missing or unreadable file yields an empty catalog. */
export function loadCatalog(env = process.env) {
  try {
    const parsed = JSON.parse(fs.readFileSync(catalogPath(env), "utf8"));
    if (parsed?.version !== CATALOG_VERSION) return emptyCatalog();
    return {
      ...emptyCatalog(),
      ...parsed,
      providers: parsed.providers ?? {},
      metadata: parsed.metadata ?? {},
      events: Array.isArray(parsed.events) ? parsed.events : []
    };
  } catch {
    return emptyCatalog();
  }
}

/** Persist the catalog atomically (write to a temp file, then rename). Best-effort. */
export function saveCatalog(catalog, env = process.env) {
  const file = catalogPath(env);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(catalog, null, 2)}\n`, "utf8");
    fs.renameSync(temp, file);
    return true;
  } catch {
    return false;
  }
}

function pushEvents(catalog, events) {
  if (events.length === 0) return;
  catalog.events = [...catalog.events, ...events].slice(-MAX_EVENTS);
}

function metadataEnabled(env) {
  const flag = String(env.ANYMODEL_METADATA ?? "").trim().toLowerCase();
  return !["off", "0", "false", "no"].includes(flag);
}

function normalizeBaseUrl(url) {
  return String(url ?? "").trim().replace(/\/+$/, "").toLowerCase();
}

/** Reduce one metadata entry to the handful of attributes the resolver uses. */
function slimMetadataModel(model) {
  const cost = model?.cost?.input;
  return {
    releaseDate: typeof model?.release_date === "string" ? model.release_date : null,
    status: typeof model?.status === "string" ? model.status : null,
    toolCall: typeof model?.tool_call === "boolean" ? model.tool_call : null,
    cost: typeof cost === "number" ? cost : null,
    context: typeof model?.limit?.context === "number" ? model.limit.context : null
  };
}

/**
 * One metadata download per catalog object: syncing several providers in the
 * same run (`models`) shares a single request instead of one each.
 */
const metadataDownloads = new WeakMap();

function downloadMetadata(catalog, url, fetchImpl, timeoutMs) {
  let byUrl = metadataDownloads.get(catalog);
  if (!byUrl) {
    byUrl = new Map();
    metadataDownloads.set(catalog, byUrl);
  }
  if (!byUrl.has(url)) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    byUrl.set(
      url,
      (async () => {
        try {
          const res = await fetchImpl(url, {
            headers: { accept: "application/json", "user-agent": "anymodel-catalog" },
            signal: controller.signal
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return await res.json();
        } finally {
          clearTimeout(timer);
        }
      })()
    );
  }
  return byUrl.get(url);
}

/**
 * Fetch public model metadata for one provider and cache the slimmed result.
 * Looks the provider up by its registry `metadata_id`, else by matching `base_url`.
 * Failures are swallowed: metadata is enrichment, never a requirement.
 */
async function refreshMetadata(catalog, providerId, provider, { env, fetchImpl, now, timeoutMs = 10000 }) {
  if (!metadataEnabled(env)) return null;

  // A good copy is reused for a day; a failed attempt is retried after an hour.
  const cached = catalog.metadata[providerId];
  const window = cached?.error ? METADATA_RETRY_SECONDS : METADATA_TTL_SECONDS;
  if (cached && secondsSince(cached.attemptedAt ?? cached.fetchedAt, now) < window) {
    return cached;
  }

  const url = env.ANYMODEL_METADATA_URL || DEFAULT_METADATA_URL;
  try {
    const data = await downloadMetadata(catalog, url, fetchImpl, timeoutMs);

    let source = provider.metadata_id && data?.[provider.metadata_id] ? provider.metadata_id : null;
    if (!source) {
      const wanted = normalizeBaseUrl(provider.base_url);
      source = Object.keys(data ?? {}).find((key) => normalizeBaseUrl(data[key]?.api) === wanted) ?? null;
    }

    const models = {};
    for (const [id, model] of Object.entries(data?.[source]?.models ?? {})) {
      models[id] = slimMetadataModel(model);
    }
    catalog.metadata[providerId] = { source, fetchedAt: toIso(now), attemptedAt: toIso(now), models };
  } catch (error) {
    catalog.metadata[providerId] = {
      ...(cached ?? { source: null, models: {} }),
      attemptedAt: toIso(now),
      error: error?.name === "AbortError" ? "Timeout" : (error?.message ?? String(error))
    };
  }
  return catalog.metadata[providerId];
}

function plausibleCreated(created, now) {
  // Some providers return 0 or a constant; only trust real, past timestamps.
  return typeof created === "number" && created > 1420070400 && created * 1000 <= now + 86400000;
}

/**
 * Best known release date of a catalog model as epoch milliseconds, or null.
 * Order of trust: public metadata, the provider's `created`, then the moment
 * this catalog first saw the model (unless that was the initial bootstrap,
 * where every model appears at once and the timestamp carries no signal).
 */
export function releaseTime(model) {
  const fromMetadata = Date.parse(model?.releaseDate ?? "");
  if (Number.isFinite(fromMetadata)) return fromMetadata;
  if (typeof model?.created === "number") return model.created * 1000;
  if (!model?.bootstrap) {
    const firstSeen = Date.parse(model?.firstSeen ?? "");
    if (Number.isFinite(firstSeen)) return firstSeen;
  }
  return null;
}

/** True when the model is currently blocked by a runtime rejection. */
export function isBlocked(entry, modelId, now = Date.now()) {
  const block = entry?.blocked?.[modelId];
  if (!block) return false;
  return Date.parse(block.until ?? "") > now;
}

/**
 * Query a provider, update its catalog entry, and record the differences.
 *
 * @param {string} providerId
 * @param {object} provider - Registry definition (`base_url`, `env_key`, ...).
 * @param {object} [opts]
 * @param {object} [opts.env=process.env]
 * @param {typeof fetch} [opts.fetchImpl=fetch]
 * @param {number} [opts.now=Date.now()]
 * @param {number} [opts.timeoutMs=15000]
 * @param {number} [opts.metadataTimeoutMs=10000]
 * @param {object} [opts.catalog] - Catalog to mutate; loaded from disk when omitted.
 * @param {boolean} [opts.save=true]
 * @returns {Promise<{ ok: boolean, keyPresent: boolean, error: string|null,
 *   entry: object|null, changes: { added: string[], removed: string[],
 *   deprecated: string[], restored: string[] }, catalog: object }>}
 */
export async function syncProvider(providerId, provider, opts = {}) {
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const now = opts.now ?? Date.now();
  const catalog = opts.catalog ?? loadCatalog(env);
  const save = opts.save ?? true;
  const changes = { added: [], removed: [], deprecated: [], restored: [] };

  const previous = catalog.providers[providerId] ?? null;
  const probe = await listProviderModels(providerId, provider, env, {
    fetchImpl,
    timeoutMs: opts.timeoutMs ?? 15000
  });

  if (!probe.ok) {
    if (previous) {
      previous.lastAttemptAt = toIso(now);
      previous.lastError = probe.error;
      if (save) saveCatalog(catalog, env);
    }
    return { ok: false, keyPresent: probe.keyPresent, error: probe.error, entry: previous, changes, catalog };
  }

  const metadata = await refreshMetadata(catalog, providerId, provider, {
    env,
    fetchImpl,
    now,
    timeoutMs: opts.metadataTimeoutMs
  });
  const listed = new Map(probe.entries.map((item) => [item.id, item]));
  const isBootstrap = !previous;
  const entry = previous ?? { models: {}, removed: {}, blocked: {}, slots: {} };
  entry.removed ??= {};
  entry.blocked ??= {};
  entry.slots ??= {};
  const nowIso = toIso(now);

  // Guard: an empty or drastically shorter list is far more likely a bad
  // response (pagination, outage, wrong plan) than a real mass retirement.
  const knownIds = Object.keys(entry.models);
  const missing = knownIds.filter((id) => !listed.has(id));
  const suspicious =
    listed.size === 0 ||
    (knownIds.length >= MASS_REMOVAL_MIN_KNOWN && missing.length / knownIds.length > MASS_REMOVAL_RATIO);

  for (const [id, item] of listed) {
    const meta = metadata?.models?.[id] ?? null;
    const existing = entry.models[id];
    const model = existing ?? { firstSeen: nowIso, bootstrap: isBootstrap };
    if (!existing) {
      if (entry.removed[id]) {
        changes.restored.push(id);
        model.firstSeen = entry.removed[id].firstSeen ?? nowIso;
        model.bootstrap = Boolean(entry.removed[id].bootstrap);
        delete entry.removed[id];
      } else if (!isBootstrap) {
        changes.added.push(id);
      }
    }
    model.lastSeen = nowIso;
    if (plausibleCreated(item.created, now)) model.created = item.created;
    if (meta) {
      const wasDeprecated = model.status === "deprecated";
      model.releaseDate = meta.releaseDate ?? model.releaseDate ?? null;
      model.status = meta.status ?? "active";
      model.toolCall = meta.toolCall;
      model.cost = meta.cost;
      model.context = meta.context;
      if (model.status === "deprecated" && !wasDeprecated && existing) changes.deprecated.push(id);
    } else {
      model.status ??= "active";
    }
    entry.models[id] = model;
  }

  if (!suspicious) {
    for (const id of missing) {
      entry.removed[id] = { ...entry.models[id], removedAt: nowIso };
      delete entry.models[id];
      delete entry.blocked[id];
      changes.removed.push(id);
    }
  }

  // Expired blocks are dropped so a model gets another chance.
  for (const [id, block] of Object.entries(entry.blocked)) {
    if (!(Date.parse(block.until ?? "") > now)) delete entry.blocked[id];
  }

  entry.fetchedAt = nowIso;
  entry.lastAttemptAt = nowIso;
  entry.lastError = null;
  entry.warning = suspicious
    ? `Provider listed ${listed.size} model(s) while ${knownIds.length} were known; removals ignored for this sync.`
    : null;
  catalog.providers[providerId] = entry;

  pushEvents(catalog, [
    ...changes.added.map((model) => ({ at: nowIso, provider: providerId, type: "added", model })),
    ...changes.removed.map((model) => ({ at: nowIso, provider: providerId, type: "removed", model })),
    ...changes.deprecated.map((model) => ({ at: nowIso, provider: providerId, type: "deprecated", model })),
    ...changes.restored.map((model) => ({ at: nowIso, provider: providerId, type: "restored", model }))
  ]);

  if (save) saveCatalog(catalog, env);
  return { ok: true, keyPresent: true, error: null, entry, changes, catalog };
}

/**
 * Return a provider's catalog entry, syncing first when it is stale.
 *
 * Fresh cache -> returned as is. Stale or missing -> one sync attempt with a
 * short timeout. A failed attempt falls back to the stale entry and is not
 * repeated for a few minutes, so an offline machine pays the timeout once.
 *
 * @returns {Promise<{ entry: object|null, catalog: object, synced: boolean,
 *   stale: boolean, error: string|null, changes: object|null }>}
 */
export async function ensureProviderCatalog(providerId, provider, opts = {}) {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now();
  const catalog = opts.catalog ?? loadCatalog(env);
  const entry = catalog.providers[providerId] ?? null;

  const fresh = entry && secondsSince(entry.fetchedAt, now) < catalogTtlSeconds(env);
  if (fresh && !opts.force) {
    return { entry, catalog, synced: false, stale: false, error: null, changes: null };
  }

  const backingOff =
    !opts.force && entry && entry.lastError && secondsSince(entry.lastAttemptAt, now) < RETRY_BACKOFF_SECONDS;
  if (backingOff || !env[provider.env_key]) {
    return {
      entry,
      catalog,
      synced: false,
      stale: Boolean(entry),
      error: entry?.lastError ?? (env[provider.env_key] ? null : `Missing env var ${provider.env_key}`),
      changes: null
    };
  }

  const result = await syncProvider(providerId, provider, {
    ...opts,
    env,
    now,
    catalog,
    // Shorter limits than `models`: this runs in front of a turn.
    timeoutMs: opts.timeoutMs ?? 8000,
    metadataTimeoutMs: opts.metadataTimeoutMs ?? 4000
  });
  return {
    entry: result.entry,
    catalog,
    synced: result.ok,
    stale: !result.ok && Boolean(result.entry),
    error: result.error,
    changes: result.ok ? result.changes : null
  };
}

/**
 * Take a model out of selection for a while after the provider rejected it.
 * Used when a listed model turns out not to be invocable with this key/plan.
 */
export function blockModel(providerId, modelId, reason, opts = {}) {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now();
  const catalog = opts.catalog ?? loadCatalog(env);
  const entry = catalog.providers[providerId];
  if (!entry) return false;

  entry.blocked ??= {};
  entry.blocked[modelId] = {
    at: toIso(now),
    until: toIso(now + blockTtlSeconds(env) * 1000),
    reason: String(reason ?? "").slice(0, 300)
  };
  pushEvents(catalog, [{ at: toIso(now), provider: providerId, type: "blocked", model: modelId }]);
  return (opts.save ?? true) ? saveCatalog(catalog, env) : true;
}

/** Record which model a tier slot currently points at; logs an event when it moves. */
export function recordSlot(catalog, providerId, slot, modelId, now = Date.now()) {
  const entry = catalog.providers[providerId];
  if (!entry) return false;
  entry.slots ??= {};
  const previous = entry.slots[slot] ?? null;
  if (previous === modelId) return false;
  entry.slots[slot] = modelId;
  if (previous) {
    pushEvents(catalog, [
      { at: toIso(now), provider: providerId, type: "slot", slot, from: previous, to: modelId }
    ]);
  }
  return true;
}
