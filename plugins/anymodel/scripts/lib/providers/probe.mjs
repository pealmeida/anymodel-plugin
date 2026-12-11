/**
 * Provider probe: lightweight health/liveliness checks and model-list discovery
 * with no external dependencies. Used by the `anymodel diagnose` CLI command
 * to verify connectivity and list available models per provider.
 */
import { buildProviderHeaders } from "./session.mjs";

/**
 * Issue a GET with the given fetch options and an AbortController timeout.
 * @param {string} url
 * @param {RequestInit} [opts]
 * @param {number} timeoutMs
 * @returns {Promise<Response>}
 */
async function fetchWithTimeout(url, opts = {}, timeoutMs, fetchImpl = globalThis.fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...opts, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Probe a single provider's /models endpoint and return available model IDs.
 *
 * @param {string} providerId - Registry key (e.g. "zai", "ollama").
 * @param {object} provider - Provider definition from registry.toml.
 * @param {object} [env=process.env] - Environment to read API keys from.
 * @param {object} [opts]
 * @param {typeof fetch} [opts.fetchImpl=fetch] - Injectable fetch (tests, catalog sync).
 * @param {number} [opts.timeoutMs=15000]
 * @returns {Promise<{providerId: string, ok: boolean, keyPresent: boolean,
 *   models: string[], entries: Array<{id: string, created: number|null}>,
 *   error: string|null}>} `models` keeps the plain id list; `entries` adds
 *   the per-model fields the catalog uses.
 */
export async function listProviderModels(providerId, provider, env = process.env, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 15000;
  const keyPresent = Boolean(env[provider.env_key]);
  const result = { providerId, ok: false, keyPresent, models: [], entries: [], error: null };

  if (!keyPresent) {
    result.error = `Missing env var ${provider.env_key}`;
    return result;
  }

  try {
    const headers = buildProviderHeaders(providerId, env[provider.env_key], { userAgent: "anymodel-probe", env });
    const res = await fetchWithTimeout(
      `${String(provider.base_url).replace(/\/+$/, "")}/models`,
      { headers },
      timeoutMs,
      opts.fetchImpl ?? globalThis.fetch
    );

    if (!res.ok) {
      result.error = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`;
      return result;
    }

    const data = await res.json();
    const listed = Array.isArray(data?.data) ? data.data : [];
    result.entries = listed
      .filter((m) => m && typeof m.id === "string" && m.id)
      .map((m) => ({ id: m.id, created: typeof m.created === "number" ? m.created : null }));
    result.models = result.entries.map((m) => m.id);
    result.ok = true;
  } catch (err) {
    if (err.name === "AbortError") {
      result.error = `Timeout after ${Math.round(timeoutMs / 1000)}s`;
    } else {
      result.error = err.message ?? String(err);
    }
  }

  return result;
}

/**
 * Run listProviderModels for every provider in the registry concurrently.
 *
 * @param {{ providers: Record<string, object> }} registry - Parsed registry
 *   object (from registry.mjs parseRegistry / loadRegistry).
 * @param {object} [env=process.env]
 * @returns {Promise<Array<{providerId: string, ok: boolean, keyPresent: boolean,
 *   models: string[], error: string|null}>>}
 */
export function probeAllProviders(registry, env = process.env) {
  const tasks = Object.entries(registry.providers ?? {}).map(
    ([id, provider]) => listProviderModels(id, provider, env)
  );
  return Promise.all(tasks);
}

/**
 * Check whether the local litellm and built-in bridges are alive.
 *
 * @param {object} [_env=process.env]
 * @returns {Promise<{litellm: boolean, builtin: boolean}>}
 */
export async function checkBridgeHealth(_env = process.env) {
  const check = async (url) => {
    try {
      const res = await fetchWithTimeout(url, {}, 3000);
      return res.ok;
    } catch {
      return false;
    }
  };

  const [litellm, builtin] = await Promise.all([
    check("http://127.0.0.1:4000/health/liveliness"),
    check("http://127.0.0.1:4001/health"),
  ]);

  return { litellm, builtin };
}
