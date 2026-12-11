import { describe, it, beforeEach } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadCatalog } from "../plugins/anymodel/scripts/lib/providers/catalog.mjs";
import {
  confirmReplacement,
  findReplacement,
  isModelUnavailableError,
  isSelector,
  parseSpec,
  resolveInCatalog,
  resolveModelSpec,
  updatePolicy
} from "../plugins/anymodel/scripts/lib/providers/resolve.mjs";

const HOUR = 60 * 60 * 1000;
const T0 = Date.parse("2026-12-01T00:00:00Z");

const REGISTRY = {
  providers: {
    test: {
      base_url: "https://provider.test/v1",
      env_key: "TEST_API_KEY",
      tiers: { flagship: ["glm", "kimi*"], review: ["kimi*"] }
    }
  }
};

function fakeNetwork(models) {
  const state = { models, calls: 0 };
  const fetchImpl = async (url) => {
    if (String(url) === "https://provider.test/v1/models") {
      state.calls += 1;
      return new Response(JSON.stringify({ data: state.models.map((id) => ({ id })) }));
    }
    return new Response("not found", { status: 404 });
  };
  return { state, fetchImpl };
}

/** Build a catalog entry directly for the pure resolver. */
function entryOf(models, { removed = {}, blocked = {} } = {}) {
  const out = { models: {}, removed, blocked, slots: {} };
  for (const [id, attrs] of Object.entries(models)) out.models[id] = { status: "active", ...attrs };
  return out;
}

function resolve(spec, entry, extra = {}) {
  return resolveInCatalog({ parsed: parseSpec(spec), entry, provider: REGISTRY.providers.test, now: T0, ...extra });
}

describe("parseSpec", () => {
  it("recognises exact ids, lineage selectors and tier selectors", () => {
    assert.strictEqual(parseSpec("zai/glm-5.2").kind, "exact");
    assert.deepStrictEqual(
      [parseSpec("zai/glm@latest").kind, parseSpec("zai/glm@latest").lineage],
      ["lineage", "glm"]
    );
    assert.strictEqual(parseSpec("zai/glm-5.2@latest").lineage, "glm");
    assert.deepStrictEqual([parseSpec("zai/@Fast").kind, parseSpec("zai/@Fast").tier], ["tier", "fast"]);
    assert.strictEqual(parseSpec("gpt-5.5"), null);
  });

  it("keeps ids that contain colons and slashes intact", () => {
    assert.strictEqual(parseSpec("ollama/gpt-oss:120b").modelId, "gpt-oss:120b");
    assert.strictEqual(parseSpec("router/moonshotai/kimi-k3").modelId, "moonshotai/kimi-k3");
  });

  it("tells selectors from exact ids", () => {
    assert.strictEqual(isSelector("zai/@flagship"), true);
    assert.strictEqual(isSelector("zai/glm@latest"), true);
    assert.strictEqual(isSelector("zai/glm-5.2"), false);
    assert.strictEqual(isSelector("sonnet"), false);
  });
});

describe("updatePolicy", () => {
  it("defaults to heal and accepts auto and pin", () => {
    assert.strictEqual(updatePolicy({}), "heal");
    assert.strictEqual(updatePolicy({ ANYMODEL_MODEL_UPDATES: "AUTO" }), "auto");
    assert.strictEqual(updatePolicy({ ANYMODEL_MODEL_UPDATES: "pin" }), "pin");
    assert.strictEqual(updatePolicy({ ANYMODEL_MODEL_UPDATES: "whatever" }), "heal");
  });
});

describe("resolveInCatalog: a new model is released", () => {
  const before = entryOf({ "glm-5.2": {}, "glm-5.2-flash": {} });
  const after = entryOf({ "glm-5.2": {}, "glm-5.2-flash": {}, "glm-5.3": {}, "glm-5.3-flash": {} });

  it("moves tier slots to the new release", () => {
    assert.strictEqual(resolve("test/@flagship", before).modelId, "glm-5.2");
    assert.strictEqual(resolve("test/@flagship", after).modelId, "glm-5.3");
    assert.strictEqual(resolve("test/@fast", before).modelId, "glm-5.2-flash");
    assert.strictEqual(resolve("test/@fast", after).modelId, "glm-5.3-flash");
  });

  it("moves lineage selectors to the new release", () => {
    assert.strictEqual(resolve("test/glm@latest", after).modelId, "glm-5.3");
    assert.strictEqual(resolve("test/glm-5.2@latest", after).modelId, "glm-5.3");
    assert.strictEqual(resolve("test/glm-5.2-flash@latest", after).modelId, "glm-5.3-flash");
  });

  it("keeps an exact id under heal, upgrades it under auto, never touches it under pin", () => {
    assert.strictEqual(resolve("test/glm-5.2", after).modelId, "glm-5.2");
    const upgraded = resolve("test/glm-5.2", after, { policy: "auto" });
    assert.deepStrictEqual([upgraded.modelId, upgraded.reason, upgraded.changed], ["glm-5.3", "upgraded", true]);
    assert.strictEqual(resolve("test/glm-5.2", after, { policy: "pin" }).modelId, "glm-5.2");
  });

  it("does not jump across lines or tiers when upgrading", () => {
    assert.strictEqual(resolve("test/glm-5.2-flash", after, { policy: "auto" }).modelId, "glm-5.3-flash");
  });

  it("compares versions numerically", () => {
    const entry = entryOf({ "glm-5.9": {}, "glm-5.10": {} });
    assert.strictEqual(resolve("test/glm@latest", entry).modelId, "glm-5.10");
  });

  it("prefers a stable release over a newer preview", () => {
    const entry = entryOf({ "hy3": {}, "hy4-preview": {} });
    assert.strictEqual(resolve("test/hy@latest", entry).modelId, "hy3");
    assert.strictEqual(resolve("test/hy4-preview@latest", entry).modelId, "hy4-preview");
  });
});

describe("resolveInCatalog: a model is removed", () => {
  const removedRecord = { "glm-5.2": { removedAt: "2026-11-30T00:00:00.000Z" } };

  it("replaces a removed exact id with the newest release of its line", () => {
    const entry = entryOf({ "glm-5.3": {}, "glm-5.4": {}, "glm-5.3-flash": {} }, { removed: removedRecord });
    const resolution = resolve("test/glm-5.2", entry);
    assert.deepStrictEqual(
      [resolution.modelId, resolution.reason, resolution.changed],
      ["glm-5.4", "replaced-removed", true]
    );
  });

  it("falls back to the same tier when the whole line is gone", () => {
    const entry = entryOf({ "kimi-k3": {}, "qwen3.8-flash": {} }, { removed: removedRecord });
    const resolution = resolve("test/glm-5.2", entry);
    assert.deepStrictEqual([resolution.modelId, resolution.tier], ["kimi-k3", "flagship"]);
  });

  it("keeps a removed id under pin", () => {
    const entry = entryOf({ "glm-5.4": {} }, { removed: removedRecord });
    assert.strictEqual(resolve("test/glm-5.2", entry, { policy: "pin" }).modelId, "glm-5.2");
  });

  it("passes through an id the catalog has never seen", () => {
    const entry = entryOf({ "glm-5.4": {} });
    const resolution = resolve("test/glm-9-unlisted", entry);
    assert.deepStrictEqual([resolution.modelId, resolution.changed], ["glm-9-unlisted", false]);
  });

  it("says so when nothing can replace it", () => {
    const entry = entryOf({ "text-embedding-3": {} }, { removed: removedRecord });
    const resolution = resolve("test/glm-5.2", entry);
    assert.strictEqual(resolution.modelId, "glm-5.2");
    assert.match(resolution.notice, /no same-tier replacement/);
  });

  it("never moves a rejected, never-listed id to another line", () => {
    const entry = entryOf({ "glm-5.4": {}, "kimi-k3": {} });
    const resolution = resolve("test/typo-model-7", entry, { exclude: ["typo-model-7"] });
    assert.deepStrictEqual([resolution.modelId, resolution.changed], ["typo-model-7", false]);
    assert.match(resolution.notice, /not in the provider's catalog.*not substituted/);
  });

  it("lets a rejected, never-listed id move within its own line", () => {
    const entry = entryOf({ "glm-5.4": {}, "kimi-k3": {} });
    const resolution = resolve("test/glm-5.9", entry, { exclude: ["glm-5.9"] });
    assert.deepStrictEqual([resolution.modelId, resolution.reason], ["glm-5.4", "replaced-blocked"]);
  });

  it("moves the tier slot to the next line in the rule list", () => {
    const entry = entryOf({ "kimi-k3": {}, "minimax-m4": {} }, { removed: removedRecord });
    const resolution = resolve("test/@flagship", entry);
    assert.deepStrictEqual([resolution.modelId, resolution.via], ["kimi-k3", 'rule "kimi*"']);
  });
});

describe("resolveInCatalog: selection rules", () => {
  it("prefers active models over deprecated ones", () => {
    const entry = entryOf({ "glm-5.4": { status: "deprecated" }, "glm-5.3": {} });
    assert.strictEqual(resolve("test/glm@latest", entry).modelId, "glm-5.3");
  });

  it("warns about a deprecated exact id and names its successor", () => {
    const entry = entryOf({ "glm-5.2": { status: "deprecated" }, "glm-5.4": {} });
    const resolution = resolve("test/glm-5.2", entry);
    assert.strictEqual(resolution.modelId, "glm-5.2");
    assert.match(resolution.notice, /deprecated.*test\/glm-5\.4/);
  });

  it("moves a deprecated id with no successor to the same tier under auto", () => {
    const entry = entryOf({ "glm-5-turbo": { status: "deprecated" }, "glm-5.4": {} });
    assert.strictEqual(resolve("test/glm-5-turbo", entry).modelId, "glm-5-turbo");
    assert.strictEqual(resolve("test/glm-5-turbo", entry, { policy: "auto" }).modelId, "glm-5.4");
  });

  it("skips blocked models and models without tool support", () => {
    const blocked = { "glm-5.4": { until: new Date(T0 + HOUR).toISOString() } };
    const entry = entryOf({ "glm-5.4": {}, "glm-5.3": {}, "glm-5.5": { toolCall: false } }, { blocked });
    assert.strictEqual(resolve("test/@flagship", entry).modelId, "glm-5.3");
    const replaced = resolve("test/glm-5.4", entry);
    assert.deepStrictEqual([replaced.modelId, replaced.reason], ["glm-5.3", "replaced-blocked"]);
  });

  it("keeps free and contributor channels out of automatic tiers", () => {
    const entry = entryOf({ "longcat-2.5-free": { releaseDate: "2026-11-02" }, "step-5": { releaseDate: "2026-06-01" } });
    assert.strictEqual(resolve("test/@flagship", entry).modelId, "step-5");
  });

  it("falls back to classification when no rule matches, newest release first", () => {
    const entry = entryOf({
      "step-5": { releaseDate: "2026-11-30" },
      "hy4": { releaseDate: "2026-11-04" },
      "hy4-flash": { releaseDate: "2026-12-01" }
    });
    const resolution = resolve("test/@flagship", entry);
    assert.deepStrictEqual([resolution.modelId, resolution.via], ["step-5", "classification"]);
  });

  it("supports custom tiers from the registry and rejects unknown ones", () => {
    const entry = entryOf({ "glm-5.4": {}, "kimi-k3": {} });
    assert.strictEqual(resolve("test/@review", entry).modelId, "kimi-k3");
    assert.throws(() => resolve("test/@nope", entry), /Unknown tier "@nope".*@flagship, @fast, @review/);
  });

  it("throws when a selector has nothing to select", () => {
    assert.throws(() => resolve("test/@fast", entryOf({ "glm-5.4": {} })), /No usable model/);
    assert.throws(() => resolve("test/qwen@latest", entryOf({ "glm-5.4": {} })), /No usable model in line "qwen"/);
  });
});

describe("resolveModelSpec", () => {
  let env;
  beforeEach(() => {
    env = {
      ANYMODEL_CACHE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "anymodel-resolve-")),
      ANYMODEL_METADATA: "off",
      TEST_API_KEY: "key"
    };
  });

  it("passes through engine-native names, test routes and empty specs", async () => {
    const { state, fetchImpl } = fakeNetwork(["glm-5.2"]);
    for (const spec of ["gpt-5.5", "mock/echo", "other/glm-5.2", null]) {
      const resolution = await resolveModelSpec(spec, { env, registry: REGISTRY, fetchImpl });
      assert.strictEqual(resolution.resolved, spec);
      assert.strictEqual(resolution.changed, false);
    }
    assert.strictEqual(state.calls, 0);
  });

  it("follows a release and a removal across syncs with no config change", async () => {
    const { state, fetchImpl } = fakeNetwork(["glm-5.2", "glm-5.2-flash", "kimi-k3"]);
    const opts = (now) => ({ env, registry: REGISTRY, fetchImpl, now });

    assert.strictEqual((await resolveModelSpec("test/@flagship", opts(T0))).resolved, "test/glm-5.2");
    assert.strictEqual((await resolveModelSpec("test/glm-5.2", opts(T0))).resolved, "test/glm-5.2");

    // Provider ships glm-5.3; picked up once the cache TTL has passed.
    state.models = ["glm-5.2", "glm-5.3", "glm-5.2-flash", "kimi-k3"];
    assert.strictEqual((await resolveModelSpec("test/@flagship", opts(T0 + HOUR))).resolved, "test/glm-5.2");
    const released = await resolveModelSpec("test/@flagship", opts(T0 + 7 * HOUR));
    assert.strictEqual(released.resolved, "test/glm-5.3");
    assert.match(released.notice, /test\/@flagship -> test\/glm-5\.3/);

    // Provider retires glm-5.2; the exact id heals to its successor.
    state.models = ["glm-5.3", "glm-5.2-flash", "kimi-k3"];
    const healed = await resolveModelSpec("test/glm-5.2", opts(T0 + 14 * HOUR));
    assert.deepStrictEqual([healed.resolved, healed.reason], ["test/glm-5.3", "replaced-removed"]);
    assert.match(healed.notice, /was removed by the provider/);

    const events = loadCatalog(env).events.map((e) => (e.type === "slot" ? `slot:${e.from}>${e.to}` : `${e.type}:${e.model}`));
    assert.deepStrictEqual(events, ["added:glm-5.3", "slot:glm-5.2>glm-5.3", "removed:glm-5.2"]);
  });

  it("does not touch the network or the cache for an exact id under pin", async () => {
    const { state, fetchImpl } = fakeNetwork(["glm-5.3"]);
    const resolution = await resolveModelSpec("test/glm-5.2", {
      env: { ...env, ANYMODEL_MODEL_UPDATES: "pin" },
      registry: REGISTRY,
      fetchImpl
    });
    assert.strictEqual(resolution.resolved, "test/glm-5.2");
    assert.strictEqual(state.calls, 0);
  });

  it("passes an exact id through and rejects a selector when no catalog is available", async () => {
    const { fetchImpl } = fakeNetwork(["glm-5.2"]);
    const noKey = { ...env, TEST_API_KEY: "" };
    const exact = await resolveModelSpec("test/glm-5.2", { env: noKey, registry: REGISTRY, fetchImpl });
    assert.strictEqual(exact.resolved, "test/glm-5.2");
    await assert.rejects(
      resolveModelSpec("test/@flagship", { env: noKey, registry: REGISTRY, fetchImpl }),
      /no model catalog for provider "test" \(Missing env var TEST_API_KEY\)/
    );
  });
});

describe("runtime rejection", () => {
  it("recognises model-unavailable errors and nothing else", () => {
    assert.strictEqual(isModelUnavailableError(404, ""), true);
    assert.strictEqual(isModelUnavailableError(400, '{"error":{"code":"model_not_found"}}'), true);
    assert.strictEqual(isModelUnavailableError(400, "The model `glm-4.6` does not exist or you do not have access"), true);
    assert.strictEqual(isModelUnavailableError(403, "Model glm-5.2 is not available on your plan"), true);
    assert.strictEqual(isModelUnavailableError(400, "tools[0].type is illegal"), false);
    assert.strictEqual(isModelUnavailableError(401, "invalid api key"), false);
    assert.strictEqual(isModelUnavailableError(429, "rate limit exceeded for model glm-5.2"), false);
    assert.strictEqual(isModelUnavailableError(500, "model not found"), false);
  });

  it("finds a replacement and blocks the rejected model once confirmed", async () => {
    const env = {
      ANYMODEL_CACHE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "anymodel-heal-")),
      ANYMODEL_METADATA: "off",
      TEST_API_KEY: "key"
    };
    // The provider still lists glm-5.4 but rejects it for this key.
    const { fetchImpl } = fakeNetwork(["glm-5.3", "glm-5.4"]);
    const opts = { env, registry: REGISTRY, fetchImpl, now: T0 };

    assert.strictEqual((await resolveModelSpec("test/@flagship", opts)).resolved, "test/glm-5.4");
    const replacement = await findReplacement("test/@flagship", "glm-5.4", opts);
    assert.strictEqual(replacement.resolved, "test/glm-5.3");

    // Nothing is blocked until the replacement is confirmed to work.
    assert.strictEqual((await resolveModelSpec("test/@flagship", opts)).resolved, "test/glm-5.4");
    confirmReplacement("test", "glm-5.4", "HTTP 403", opts);
    assert.strictEqual((await resolveModelSpec("test/@flagship", opts)).resolved, "test/glm-5.3");
    assert.strictEqual((await resolveModelSpec("test/glm-5.4", opts)).reason, "replaced-blocked");
  });

  it("offers no replacement under pin", async () => {
    const env = {
      ANYMODEL_CACHE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "anymodel-heal-")),
      ANYMODEL_METADATA: "off",
      ANYMODEL_MODEL_UPDATES: "pin",
      TEST_API_KEY: "key"
    };
    const { fetchImpl } = fakeNetwork(["glm-5.3", "glm-5.4"]);
    assert.strictEqual(await findReplacement("test/glm-5.4", "glm-5.4", { env, registry: REGISTRY, fetchImpl }), null);
  });

  it("offers no cross-line replacement for a mistyped id", async () => {
    const env = {
      ANYMODEL_CACHE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "anymodel-heal-")),
      ANYMODEL_METADATA: "off",
      TEST_API_KEY: "key"
    };
    const { fetchImpl } = fakeNetwork(["glm-5.3", "kimi-k3"]);
    const opts = { env, registry: REGISTRY, fetchImpl, now: T0 };
    assert.strictEqual(await findReplacement("test/typo-model-7", "typo-model-7", opts), null);
  });
});
