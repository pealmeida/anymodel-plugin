import { describe, it } from "node:test";
import assert from "node:assert";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COMPANION = path.resolve(__dirname, "../plugins/anymodel/scripts/companion.mjs");

// The suite must be hermetic: scrub provider credentials so no test can make a
// live API call, regardless of what the developer's environment exports.
const CREDENTIAL_ENV_KEYS = ["ANYMODEL_ENV_FILE", "ZAI_API_KEY", "OLLAMA_API_KEY", "OPENCODE_API_KEY"];

const HERMETIC_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "anymodel-test-cache-"));

function hermeticEnv() {
  const env = { ...process.env };
  for (const key of CREDENTIAL_ENV_KEYS) delete env[key];
  // Keep the model catalog cache out of the developer's real cache directory.
  env.ANYMODEL_CACHE_DIR = HERMETIC_CACHE_DIR;
  return env;
}

function runCompanion(args = [], env = {}) {
  return spawnSync(process.execPath, [COMPANION, ...args], {
    env: { ...hermeticEnv(), ...env },
    encoding: "utf8",
    timeout: 10000,
  });
}

describe("companion.mjs CLI", () => {
  describe("help and usage", () => {
    it("prints usage with --help", () => {
      const result = runCompanion(["--help"]);
      assert.strictEqual(result.status, 0);
      assert.ok(result.stdout.includes("Usage:"));
      assert.ok(result.stdout.includes("delegate"));
      assert.ok(result.stdout.includes("review"));
      assert.ok(result.stdout.includes("status"));
    });

    it("prints usage with -h", () => {
      const result = runCompanion(["-h"]);
      assert.strictEqual(result.status, 0);
      assert.ok(result.stdout.includes("Usage:"));
    });

    it("prints usage with no arguments", () => {
      const result = runCompanion([]);
      assert.strictEqual(result.status, 0);
      assert.ok(result.stdout.includes("Usage:"));
    });

    it("errors on unknown command", () => {
      const result = runCompanion(["nonexistent"]);
      assert.notStrictEqual(result.status, 0);
      assert.ok(result.stderr.includes("Unknown command"));
    });
  });

  describe("models", () => {
    it("returns JSON with --json flag", () => {
      const result = runCompanion(["models", "--json"]);
      assert.strictEqual(result.status, 0);
      const parsed = JSON.parse(result.stdout);
      assert.strictEqual(parsed.ok, true);
      assert.strictEqual(parsed.command, "models");
      assert.ok(Array.isArray(parsed.providers));
    });

    it("returns human-readable output without --json", () => {
      const result = runCompanion(["models"]);
      assert.strictEqual(result.status, 0);
      assert.ok(result.stdout.includes("AnyModel Providers"));
    });

    it("filters by provider with --provider flag", () => {
      const result = runCompanion(["models", "--provider", "zai", "--json"]);
      assert.strictEqual(result.status, 0);
      const parsed = JSON.parse(result.stdout);
      assert.ok(Array.isArray(parsed.providers));
      for (const p of parsed.providers) {
        assert.strictEqual(p.providerId, "zai");
      }
    });

    it("prints help with --help", () => {
      const result = runCompanion(["models", "--help"]);
      assert.strictEqual(result.status, 0);
      assert.ok(result.stdout.includes("Usage:"));
    });
  });

  describe("resolve", () => {
    const cacheEnv = () => ({ ANYMODEL_CACHE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "anymodel-cli-")) });

    it("prints usage without a spec", () => {
      const result = runCompanion(["resolve"]);
      assert.strictEqual(result.status, 0);
      assert.ok(result.stdout.includes("Usage: companion.mjs resolve"));
    });

    it("passes an exact id through when no catalog is available", () => {
      const result = runCompanion(["resolve", "zai/glm-5.4", "--json"], cacheEnv());
      assert.strictEqual(result.status, 0);
      const parsed = JSON.parse(result.stdout);
      assert.strictEqual(parsed.resolved, "zai/glm-5.4");
      assert.strictEqual(parsed.changed, false);
      assert.strictEqual(parsed.policy, "heal");
    });

    it("fails clearly for a selector when the provider key is missing", () => {
      const result = runCompanion(["resolve", "zai/@flagship"], cacheEnv());
      assert.notStrictEqual(result.status, 0);
      assert.ok(result.stderr.includes('no model catalog for provider "zai"'));
      assert.ok(result.stderr.includes("ZAI_API_KEY"));
    });

    it("resolves from a cached catalog without a key", () => {
      const env = cacheEnv();
      const now = new Date().toISOString();
      fs.writeFileSync(
        path.join(env.ANYMODEL_CACHE_DIR, "catalog.json"),
        JSON.stringify({
          version: 1,
          providers: {
            zai: {
              fetchedAt: now,
              models: { "glm-5.3": { firstSeen: now }, "glm-5.4": { firstSeen: now }, "glm-5.3-flash": { firstSeen: now } },
              removed: { "glm-5.2": { removedAt: now } },
              blocked: {},
              slots: {}
            }
          },
          metadata: {},
          events: []
        })
      );

      const flagship = JSON.parse(runCompanion(["resolve", "zai/@flagship", "--json"], env).stdout);
      assert.strictEqual(flagship.resolved, "zai/glm-5.4");
      const fast = JSON.parse(runCompanion(["resolve", "zai/@fast", "--json"], env).stdout);
      assert.strictEqual(fast.resolved, "zai/glm-5.3-flash");
      const healed = JSON.parse(runCompanion(["resolve", "zai/glm-5.2", "--json"], env).stdout);
      assert.deepStrictEqual([healed.resolved, healed.reason], ["zai/glm-5.4", "replaced-removed"]);
    });
  });

  describe("setup", () => {
    it("returns JSON with --json flag", () => {
      const result = runCompanion(["setup", "--json"]);
      assert.strictEqual(result.status, 0);
      const parsed = JSON.parse(result.stdout);
      assert.strictEqual(parsed.ok, true);
      assert.strictEqual(parsed.command, "setup");
      assert.ok(Array.isArray(parsed.engines));
    });

    it("returns human-readable output without --json", () => {
      const result = runCompanion(["setup"]);
      assert.strictEqual(result.status, 0);
      assert.ok(result.stdout.includes("AnyModel Setup"));
      assert.ok(result.stdout.includes("Engines:"));
    });

    it("prints help with --help", () => {
      const result = runCompanion(["setup", "--help"]);
      assert.strictEqual(result.status, 0);
      assert.ok(result.stdout.includes("Usage:"));
    });
  });

  describe("status", () => {
    it("returns JSON with --json flag", () => {
      const result = runCompanion(["status", "--json"]);
      assert.strictEqual(result.status, 0);
      const parsed = JSON.parse(result.stdout);
      assert.ok(parsed.sessionRuntime);
      assert.ok(Array.isArray(parsed.running));
      assert.ok(Array.isArray(parsed.recent));
    });

    it("returns human-readable output without --json", () => {
      const result = runCompanion(["status"]);
      assert.strictEqual(result.status, 0);
      assert.ok(result.stdout.includes("AnyModel Status"));
    });

    it("prints help with --help", () => {
      const result = runCompanion(["status", "--help"]);
      assert.strictEqual(result.status, 0);
      assert.ok(result.stdout.includes("Usage:"));
    });
  });

  describe("result", () => {
    it("errors when no job id is provided", () => {
      const result = runCompanion(["result"]);
      assert.notStrictEqual(result.status, 0);
    });

    it("prints help with --help", () => {
      const result = runCompanion(["result", "--help"]);
      assert.strictEqual(result.status, 0);
      assert.ok(result.stdout.includes("Usage:"));
    });
  });

  describe("cancel", () => {
    it("errors when no job id is provided and no active jobs", () => {
      const result = runCompanion(["cancel"]);
      assert.notStrictEqual(result.status, 0);
    });

    it("prints help with --help", () => {
      const result = runCompanion(["cancel", "--help"]);
      assert.strictEqual(result.status, 0);
      assert.ok(result.stdout.includes("Usage:"));
    });
  });

  describe("delegate", () => {
    it("surfaces the missing-key error without credentials", () => {
      const result = runCompanion(["delegate", "--json", "--engine", "direct", "--model", "zai/glm-5.2", "hello"]);
      assert.notStrictEqual(result.status, 0);
      const output = result.stdout + result.stderr;
      assert.ok(output.includes("ZAI_API_KEY"), "should name the required env var");
    });

    it("prints help with --help", () => {
      const result = runCompanion(["delegate", "--help"]);
      assert.strictEqual(result.status, 0);
      assert.ok(result.stdout.includes("Usage:"));
    });
  });

  describe("review", () => {
    it("surfaces the missing-key error without credentials", () => {
      const result = runCompanion(["review", "--json", "--engine", "direct", "--model", "zai/glm-5.2"]);
      assert.notStrictEqual(result.status, 0);
      const output = result.stdout + result.stderr;
      assert.ok(output.includes("ZAI_API_KEY"), "should name the required env var");
    });

    it("prints help with --help", () => {
      const result = runCompanion(["review", "--help"]);
      assert.strictEqual(result.status, 0);
      assert.ok(result.stdout.includes("Usage:"));
    });
  });

  describe("adversarial-review", () => {
    it("surfaces the missing-key error without credentials", () => {
      const result = runCompanion(["adversarial-review", "--json", "--engine", "direct", "--model", "zai/glm-5.2"]);
      assert.notStrictEqual(result.status, 0);
      const output = result.stdout + result.stderr;
      assert.ok(output.includes("ZAI_API_KEY"), "should name the required env var");
    });

    it("prints help with --help", () => {
      const result = runCompanion(["adversarial-review", "--help"]);
      assert.strictEqual(result.status, 0);
      assert.ok(result.stdout.includes("Usage:"));
    });
  });

  describe("shim", () => {
    it("prints help with --help", () => {
      const result = runCompanion(["shim", "--help"]);
      assert.strictEqual(result.status, 0);
      assert.ok(result.stdout.includes("Usage:"));
    });
  });

  describe("output normalization", () => {
    it("normalizes Codex branding in error messages", () => {
      const result = runCompanion(["nonexistent"]);
      assert.notStrictEqual(result.status, 0);
      assert.ok(!result.stderr.includes("/codex:"));
    });
  });
});
