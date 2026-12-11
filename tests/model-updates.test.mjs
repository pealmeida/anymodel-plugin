/**
 * End-to-end model update behaviour against a local fake provider:
 * the shim and the direct engine follow releases and removals without any
 * change to the spec the caller uses. No live API calls.
 */
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { loadCatalog } from "../plugins/anymodel/scripts/lib/providers/catalog.mjs";
import { startShimServer } from "../plugins/anymodel/scripts/lib/providers/shim-server.mjs";

/** Fake OpenAI-compatible provider. `listed` is what /models returns; `served` is what it will run. */
const provider = { listed: [], served: new Set(), chatCalls: [] };
let providerServer;
let providerUrl;

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

function post(url, body) {
  return fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

before(async () => {
  providerServer = http.createServer(async (req, res) => {
    const send = (status, payload) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    if (req.method === "GET" && req.url === "/v1/models") {
      send(200, { data: provider.listed.map((id) => ({ id })) });
      return;
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      const body = JSON.parse(await readBody(req));
      provider.chatCalls.push(body.model);
      if (!provider.served.has(body.model)) {
        send(404, { error: { message: `The model \`${body.model}\` does not exist`, code: "model_not_found" } });
        return;
      }
      send(200, { choices: [{ message: { role: "assistant", content: `answer from ${body.model}` } }] });
      return;
    }
    send(404, { error: { message: "not found" } });
  });
  providerUrl = `http://127.0.0.1:${await listen(providerServer)}/v1`;
});

after(() => providerServer?.close());

let env;
beforeEach(() => {
  provider.chatCalls = [];
  env = {
    ANYMODEL_CACHE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "anymodel-updates-")),
    ANYMODEL_METADATA: "off",
    FAKE_API_KEY: "key"
  };
});

function answerOf(responseBody) {
  return responseBody.output?.[0]?.content?.[0]?.text;
}

describe("shim: model updates", () => {
  let shim;
  let shimUrl;

  before(async () => {
    const registry = { providers: { fake: { base_url: providerUrl, env_key: "FAKE_API_KEY", quirks: [] } } };
    // The shim reads `env` per request, so tests can swap the cache dir.
    const liveEnv = new Proxy({}, { get: (_, key) => env[key] });
    shim = startShimServer({ port: 0, host: "127.0.0.1", env: liveEnv, registry });
    await new Promise((resolve) => shim.on("listening", resolve));
    shimUrl = `http://127.0.0.1:${shim.address().port}/v1/responses`;
  });

  after(() => shim?.close());

  it("resolves a tier selector to the provider's current model", async () => {
    provider.listed = ["glm-5.2", "glm-5.3", "glm-5.3-flash"];
    provider.served = new Set(provider.listed);

    const res = await post(shimUrl, { model: "fake/@flagship", input: "hi" });
    const body = await res.json();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(answerOf(body), "answer from glm-5.3");
    assert.strictEqual(body.model, "fake/@flagship", "the client keeps seeing the name it sent");
  });

  it("retries on the replacement when the provider has retired the model", async () => {
    // Catalog is synced while glm-5.2 still exists...
    provider.listed = ["glm-5.2", "glm-5.2-flash"];
    provider.served = new Set(provider.listed);
    assert.strictEqual(answerOf(await (await post(shimUrl, { model: "fake/glm-5.2", input: "hi" })).json()), "answer from glm-5.2");

    // ...then the provider replaces it. The cache is still fresh, so the
    // first call hits the 404 and the shim heals within the same request.
    provider.listed = ["glm-5.3", "glm-5.2-flash"];
    provider.served = new Set(provider.listed);
    provider.chatCalls = [];

    const res = await post(shimUrl, { model: "fake/glm-5.2", input: "hi" });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(answerOf(await res.json()), "answer from glm-5.3");
    assert.deepStrictEqual(provider.chatCalls, ["glm-5.2", "glm-5.3"]);

    // The next call goes straight to the replacement.
    provider.chatCalls = [];
    await post(shimUrl, { model: "fake/glm-5.2", input: "hi" });
    assert.deepStrictEqual(provider.chatCalls, ["glm-5.3"]);
    assert.ok(loadCatalog(env).providers.fake.removed["glm-5.2"]);
  });

  it("blocks a model that is listed but not invocable, after the replacement works", async () => {
    provider.listed = ["glm-5.3", "glm-5.4"];
    provider.served = new Set(["glm-5.3"]);

    const res = await post(shimUrl, { model: "fake/@flagship", input: "hi" });
    assert.strictEqual(answerOf(await res.json()), "answer from glm-5.3");
    assert.deepStrictEqual(provider.chatCalls, ["glm-5.4", "glm-5.3"]);
    assert.ok(loadCatalog(env).providers.fake.blocked["glm-5.4"]);

    provider.chatCalls = [];
    await post(shimUrl, { model: "fake/@flagship", input: "hi" });
    assert.deepStrictEqual(provider.chatCalls, ["glm-5.3"]);
  });

  it("returns the provider error and blocks nothing when no replacement works", async () => {
    provider.listed = ["glm-5.3", "glm-5.4"];
    provider.served = new Set();

    const res = await post(shimUrl, { model: "fake/glm-5.4", input: "hi" });
    assert.strictEqual(res.status, 404);
    assert.match((await res.json()).error.message, /glm-5\.4/);
    assert.deepStrictEqual(loadCatalog(env).providers.fake.blocked, {});
  });

  it("surfaces the provider error for a mistyped id instead of running another line", async () => {
    provider.listed = ["glm-5.3", "kimi-k3"];
    provider.served = new Set(provider.listed);

    const res = await post(shimUrl, { model: "fake/typo-model-7", input: "hi" });
    assert.strictEqual(res.status, 404);
    assert.deepStrictEqual(provider.chatCalls, ["typo-model-7"]);
    assert.deepStrictEqual(loadCatalog(env).providers.fake.blocked, {});
  });

  it("never substitutes under the pin policy", async () => {
    env.ANYMODEL_MODEL_UPDATES = "pin";
    provider.listed = ["glm-5.3"];
    provider.served = new Set(provider.listed);

    const res = await post(shimUrl, { model: "fake/glm-5.2", input: "hi" });
    assert.strictEqual(res.status, 404);
    assert.deepStrictEqual(provider.chatCalls, ["glm-5.2"]);
  });

  it("rejects a selector for an unknown tier with a clear error", async () => {
    provider.listed = ["glm-5.3"];
    provider.served = new Set(provider.listed);

    const res = await post(shimUrl, { model: "fake/@nope", input: "hi" });
    assert.strictEqual(res.status, 400);
    assert.match((await res.json()).error.message, /Unknown tier "@nope"/);
  });
});

describe("direct engine: model updates", () => {
  const ZAI = "https://api.z.ai/api/coding/paas/v4";
  const zai = { listed: [], served: new Set(), chatCalls: [] };
  const realFetch = globalThis.fetch;
  const savedEnv = {};
  let dispatchTurn;

  before(async () => {
    // The direct engine talks to the shipped registry's Z.AI endpoint through
    // global fetch; intercept that host and leave everything else alone.
    globalThis.fetch = async (url, init) => {
      const target = String(url);
      if (target === `${ZAI}/models`) {
        return new Response(JSON.stringify({ data: zai.listed.map((id) => ({ id })) }));
      }
      if (target === `${ZAI}/chat/completions`) {
        const body = JSON.parse(init.body);
        zai.chatCalls.push(body.model);
        if (!zai.served.has(body.model)) {
          return new Response(JSON.stringify({ error: { code: "model_not_found", message: "model not found" } }), {
            status: 404
          });
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { role: "assistant", content: `answer from ${body.model}` } }] })
        );
      }
      return realFetch(url, init);
    };
    ({ dispatchTurn } = await import("../plugins/anymodel/scripts/lib/engines/index.mjs"));
  });

  after(() => {
    globalThis.fetch = realFetch;
  });

  beforeEach(() => {
    zai.chatCalls = [];
    for (const key of ["ANYMODEL_CACHE_DIR", "ANYMODEL_METADATA", "ANYMODEL_MODEL_UPDATES", "ZAI_API_KEY"]) {
      savedEnv[key] = process.env[key];
    }
    process.env.ANYMODEL_CACHE_DIR = env.ANYMODEL_CACHE_DIR;
    process.env.ANYMODEL_METADATA = "off";
    process.env.ZAI_API_KEY = "key";
    delete process.env.ANYMODEL_MODEL_UPDATES;
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function delegate(model) {
    return dispatchTurn({ command: "delegate", cwd: os.tmpdir(), options: { engine: "direct", model }, prompt: "hi" });
  }

  it("runs a tier selector on the current model and reports both names", async () => {
    zai.listed = ["glm-5.3", "glm-5.4", "glm-5.3-flash"];
    zai.served = new Set(zai.listed);

    const result = await delegate("zai/@flagship");
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.finalMessage, "answer from glm-5.4");
    assert.strictEqual(result.model, "zai/glm-5.4");
    assert.strictEqual(result.requestedModel, "zai/@flagship");
    assert.strictEqual(result.modelResolution, "tier");
  });

  it("leaves the payload unchanged for an exact id that still exists", async () => {
    zai.listed = ["glm-5.3", "glm-5.4"];
    zai.served = new Set(zai.listed);

    const result = await delegate("zai/glm-5.3");
    assert.strictEqual(result.model, "zai/glm-5.3");
    assert.ok(!("requestedModel" in result));
    assert.deepStrictEqual(zai.chatCalls, ["glm-5.3"]);
  });

  it("heals an exact id the provider retired mid-cache and remembers it", async () => {
    zai.listed = ["glm-5.2", "glm-5.3-flash"];
    zai.served = new Set(zai.listed);
    await delegate("zai/glm-5.2");

    zai.listed = ["glm-5.4", "glm-5.3-flash"];
    zai.served = new Set(zai.listed);
    zai.chatCalls = [];

    const healed = await delegate("zai/glm-5.2");
    assert.strictEqual(healed.ok, true);
    assert.strictEqual(healed.finalMessage, "answer from glm-5.4");
    assert.deepStrictEqual(zai.chatCalls, ["glm-5.2", "glm-5.4"]);
    assert.strictEqual(healed.model, "zai/glm-5.4");
    assert.strictEqual(healed.requestedModel, "zai/glm-5.2");
    assert.strictEqual(healed.modelResolution, "replaced-unavailable");

    zai.chatCalls = [];
    const next = await delegate("zai/glm-5.2");
    assert.deepStrictEqual(zai.chatCalls, ["glm-5.4"]);
    assert.strictEqual(next.model, "zai/glm-5.4");
    assert.strictEqual(next.modelResolution, "replaced-removed");
  });

  it("returns a clear error for a selector that cannot be resolved", async () => {
    delete process.env.ZAI_API_KEY;
    const result = await delegate("zai/@flagship");
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.status, "error");
    assert.match(result.message, /no model catalog for provider "zai"/);
  });
});
