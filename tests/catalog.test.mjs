import { describe, it, beforeEach } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  blockModel,
  catalogPath,
  ensureProviderCatalog,
  isBlocked,
  loadCatalog,
  syncProvider
} from "../plugins/anymodel/scripts/lib/providers/catalog.mjs";

const PROVIDER = { base_url: "https://provider.test/v1", env_key: "TEST_API_KEY", metadata_id: "test-plan" };
const HOUR = 60 * 60 * 1000;
const T0 = Date.parse("2026-12-01T00:00:00Z");

/** Fake network: a mutable model list for the provider and optional metadata. */
function fakeNetwork({ models = [], metadata = null, failModels = false } = {}) {
  const state = { models, metadata, failModels, calls: [] };
  const fetchImpl = async (url) => {
    state.calls.push(String(url));
    if (String(url) === "https://provider.test/v1/models") {
      if (state.failModels) return new Response("boom", { status: 500 });
      return new Response(JSON.stringify({ data: state.models.map((id) => ({ id })) }));
    }
    if (String(url).startsWith("https://models.dev")) {
      if (!state.metadata) return new Response("unavailable", { status: 503 });
      return new Response(JSON.stringify({ "test-plan": { api: PROVIDER.base_url, models: state.metadata } }));
    }
    return new Response("not found", { status: 404 });
  };
  return { state, fetchImpl };
}

let env;
beforeEach(() => {
  env = {
    ANYMODEL_CACHE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "anymodel-catalog-")),
    TEST_API_KEY: "key"
  };
});

describe("syncProvider", () => {
  it("bootstraps a catalog without reporting every model as new", async () => {
    const { fetchImpl } = fakeNetwork({ models: ["glm-5.2", "glm-5.2-flash"] });
    const result = await syncProvider("test", PROVIDER, { env, fetchImpl, now: T0 });

    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(Object.keys(result.entry.models), ["glm-5.2", "glm-5.2-flash"]);
    assert.deepStrictEqual(result.changes.added, []);
    assert.ok(fs.existsSync(catalogPath(env)));
  });

  it("records added and removed models between syncs", async () => {
    const { state, fetchImpl } = fakeNetwork({ models: ["glm-5.2", "glm-5.2-flash", "kimi-k3"] });
    await syncProvider("test", PROVIDER, { env, fetchImpl, now: T0 });

    state.models = ["glm-5.3", "glm-5.2-flash", "kimi-k3"];
    const result = await syncProvider("test", PROVIDER, { env, fetchImpl, now: T0 + HOUR });

    assert.deepStrictEqual(result.changes.added, ["glm-5.3"]);
    assert.deepStrictEqual(result.changes.removed, ["glm-5.2"]);
    assert.ok(result.entry.removed["glm-5.2"].removedAt);
    assert.ok(!result.entry.models["glm-5.2"]);

    const events = loadCatalog(env).events.map((e) => `${e.type}:${e.model}`);
    assert.deepStrictEqual(events, ["added:glm-5.3", "removed:glm-5.2"]);
  });

  it("restores a model that comes back", async () => {
    const { state, fetchImpl } = fakeNetwork({ models: ["a-1", "a-2", "b-1"] });
    await syncProvider("test", PROVIDER, { env, fetchImpl, now: T0 });
    state.models = ["a-2", "b-1"];
    await syncProvider("test", PROVIDER, { env, fetchImpl, now: T0 + HOUR });
    state.models = ["a-1", "a-2", "b-1"];
    const result = await syncProvider("test", PROVIDER, { env, fetchImpl, now: T0 + 2 * HOUR });

    assert.deepStrictEqual(result.changes.restored, ["a-1"]);
    assert.ok(result.entry.models["a-1"]);
    assert.ok(!result.entry.removed["a-1"]);
  });

  it("ignores removals when the provider suddenly lists far fewer models", async () => {
    const { state, fetchImpl } = fakeNetwork({ models: ["a-1", "b-1", "c-1", "d-1"] });
    await syncProvider("test", PROVIDER, { env, fetchImpl, now: T0 });

    state.models = ["a-1"];
    const result = await syncProvider("test", PROVIDER, { env, fetchImpl, now: T0 + HOUR });

    assert.deepStrictEqual(result.changes.removed, []);
    assert.strictEqual(Object.keys(result.entry.models).length, 4);
    assert.match(result.entry.warning, /removals ignored/);
  });

  it("keeps the previous snapshot when the provider call fails", async () => {
    const { state, fetchImpl } = fakeNetwork({ models: ["glm-5.2"] });
    await syncProvider("test", PROVIDER, { env, fetchImpl, now: T0 });

    state.failModels = true;
    const result = await syncProvider("test", PROVIDER, { env, fetchImpl, now: T0 + HOUR });

    assert.strictEqual(result.ok, false);
    assert.match(result.error, /HTTP 500/);
    assert.deepStrictEqual(Object.keys(result.entry.models), ["glm-5.2"]);
  });

  it("reports a missing key without calling the network", async () => {
    const { state, fetchImpl } = fakeNetwork({ models: ["glm-5.2"] });
    const result = await syncProvider("test", PROVIDER, { env: { ...env, TEST_API_KEY: "" }, fetchImpl, now: T0 });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.keyPresent, false);
    assert.deepStrictEqual(state.calls, []);
  });

  it("enriches models with metadata and flags a new deprecation", async () => {
    const { state, fetchImpl } = fakeNetwork({
      models: ["glm-5.2", "glm-5.3"],
      metadata: {
        "glm-5.2": { release_date: "2026-06-13", tool_call: true, cost: { input: 0 } },
        "glm-5.3": { release_date: "2026-08-14", tool_call: true, cost: { input: 0 } }
      }
    });
    const first = await syncProvider("test", PROVIDER, { env, fetchImpl, now: T0 });
    assert.strictEqual(first.entry.models["glm-5.3"].releaseDate, "2026-08-14");
    assert.strictEqual(first.entry.models["glm-5.2"].status, "active");

    // Metadata is cached for a day; move past it and deprecate glm-5.2.
    state.metadata["glm-5.2"].status = "deprecated";
    const second = await syncProvider("test", PROVIDER, { env, fetchImpl, now: T0 + 25 * HOUR });
    assert.strictEqual(second.entry.models["glm-5.2"].status, "deprecated");
    assert.deepStrictEqual(second.changes.deprecated, ["glm-5.2"]);
  });

  it("works without metadata and never fetches it when disabled", async () => {
    const { state, fetchImpl } = fakeNetwork({ models: ["glm-5.2"] });
    const result = await syncProvider("test", PROVIDER, {
      env: { ...env, ANYMODEL_METADATA: "off" },
      fetchImpl,
      now: T0
    });

    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(state.calls, ["https://provider.test/v1/models"]);
  });
});

describe("ensureProviderCatalog", () => {
  it("serves a fresh cache without a network call", async () => {
    const { state, fetchImpl } = fakeNetwork({ models: ["glm-5.2"] });
    env.ANYMODEL_METADATA = "off";
    await ensureProviderCatalog("test", PROVIDER, { env, fetchImpl, now: T0 });
    const again = await ensureProviderCatalog("test", PROVIDER, { env, fetchImpl, now: T0 + HOUR });

    assert.strictEqual(again.synced, false);
    assert.strictEqual(state.calls.length, 1);
  });

  it("re-syncs once the cache is older than the TTL", async () => {
    const { state, fetchImpl } = fakeNetwork({ models: ["glm-5.2"] });
    env.ANYMODEL_METADATA = "off";
    await ensureProviderCatalog("test", PROVIDER, { env, fetchImpl, now: T0 });
    state.models = ["glm-5.2", "glm-5.3"];
    const later = await ensureProviderCatalog("test", PROVIDER, { env, fetchImpl, now: T0 + 7 * HOUR });

    assert.strictEqual(later.synced, true);
    assert.deepStrictEqual(later.changes.added, ["glm-5.3"]);
  });

  it("falls back to the stale cache on failure and backs off", async () => {
    const { state, fetchImpl } = fakeNetwork({ models: ["glm-5.2"] });
    env.ANYMODEL_METADATA = "off";
    await ensureProviderCatalog("test", PROVIDER, { env, fetchImpl, now: T0 });

    state.failModels = true;
    const stale = await ensureProviderCatalog("test", PROVIDER, { env, fetchImpl, now: T0 + 7 * HOUR });
    assert.strictEqual(stale.stale, true);
    assert.deepStrictEqual(Object.keys(stale.entry.models), ["glm-5.2"]);

    const callsAfterFailure = state.calls.length;
    await ensureProviderCatalog("test", PROVIDER, { env, fetchImpl, now: T0 + 7 * HOUR + 60 * 1000 });
    assert.strictEqual(state.calls.length, callsAfterFailure, "no retry inside the backoff window");
  });

  it("returns no entry when there is no key and no cache", async () => {
    const { fetchImpl } = fakeNetwork({ models: ["glm-5.2"] });
    const result = await ensureProviderCatalog("test", PROVIDER, { env: { ...env, TEST_API_KEY: "" }, fetchImpl, now: T0 });

    assert.strictEqual(result.entry, null);
    assert.match(result.error, /Missing env var TEST_API_KEY/);
  });
});

describe("blockModel", () => {
  it("blocks a model for the configured window and expires", async () => {
    const { fetchImpl } = fakeNetwork({ models: ["glm-5.2", "glm-5.3"] });
    env.ANYMODEL_METADATA = "off";
    await syncProvider("test", PROVIDER, { env, fetchImpl, now: T0 });

    blockModel("test", "glm-5.3", "HTTP 404: model not found", { env, now: T0 });
    const entry = loadCatalog(env).providers.test;
    assert.strictEqual(isBlocked(entry, "glm-5.3", T0 + HOUR), true);
    assert.strictEqual(isBlocked(entry, "glm-5.3", T0 + 7 * HOUR), false);
    assert.strictEqual(isBlocked(entry, "glm-5.2", T0 + HOUR), false);
  });
});

describe("metadata download", () => {
  it("is shared by providers synced against the same catalog object", async () => {
    const { state, fetchImpl } = fakeNetwork({ models: ["glm-5.2"], metadata: { "glm-5.2": { release_date: "2026-06-13" } } });
    const catalog = loadCatalog(env);
    await Promise.all([
      syncProvider("one", PROVIDER, { env, fetchImpl, now: T0, catalog, save: false }),
      syncProvider("two", PROVIDER, { env, fetchImpl, now: T0, catalog, save: false })
    ]);

    assert.strictEqual(state.calls.filter((url) => url.startsWith("https://models.dev")).length, 1);
    assert.strictEqual(catalog.providers.one.models["glm-5.2"].releaseDate, "2026-06-13");
    assert.strictEqual(catalog.providers.two.models["glm-5.2"].releaseDate, "2026-06-13");
  });

  it("does not fail the sync when metadata is unreachable", async () => {
    const { fetchImpl } = fakeNetwork({ models: ["glm-5.2"], metadata: null });
    const result = await syncProvider("test", PROVIDER, { env, fetchImpl, now: T0 });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.entry.models["glm-5.2"].status, "active");
    assert.match(loadCatalog(env).metadata.test.error, /HTTP 503/);
  });
});
