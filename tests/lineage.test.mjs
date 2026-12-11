import { describe, it } from "node:test";
import assert from "node:assert";

import {
  compareVersions,
  matchLineage,
  parseModelId,
  tierOf
} from "../plugins/anymodel/scripts/lib/providers/lineage.mjs";

describe("parseModelId", () => {
  it("groups releases of one line under the same lineage", () => {
    for (const id of ["glm-4.7", "glm-5", "glm-5.2", "glm-5.4"]) {
      assert.strictEqual(parseModelId(id).lineage, "glm", id);
    }
    assert.deepStrictEqual(parseModelId("glm-5.4").version, [5, 4]);
  });

  it("keeps variants in their own lineage", () => {
    assert.strictEqual(parseModelId("glm-5.3-flash").lineage, "glm-flash");
    assert.strictEqual(parseModelId("glm-5-turbo").lineage, "glm-turbo");
    assert.strictEqual(parseModelId("glm-4.6v").lineage, "glm-v");
    assert.strictEqual(parseModelId("kimi-k3.1-pro").lineage, "kimi-pro");
    assert.strictEqual(parseModelId("gpt-5.1-codex-mini").lineage, "gpt-codex-mini");
  });

  it("reads versions glued to a word or letter", () => {
    assert.deepStrictEqual(parseModelId("qwen3.8-max"), { ...parseModelId("qwen3.8-max"), lineage: "qwen-max", version: [3, 8] });
    assert.strictEqual(parseModelId("kimi-k3").lineage, "kimi");
    assert.strictEqual(parseModelId("minimax-m4").lineage, "minimax");
    assert.strictEqual(parseModelId("deepseek-v4.1-flash").lineage, "deepseek-flash");
    assert.deepStrictEqual(parseModelId("deepseek-v4.1-flash").version, [4, 1]);
    assert.strictEqual(parseModelId("hy4-flash").lineage, "hy-flash");
  });

  it("keeps a single-letter name when it is the whole model", () => {
    assert.strictEqual(parseModelId("o3").lineage, "o");
    assert.strictEqual(parseModelId("o4-mini").lineage, "o-mini");
  });

  it("joins dashed version parts", () => {
    assert.deepStrictEqual(parseModelId("claude-opus-4-5").version, [4, 5]);
    assert.strictEqual(parseModelId("claude-opus-4-5").lineage, "claude-opus");
    assert.strictEqual(parseModelId("claude-3-5-haiku").lineage, "claude-haiku");
  });

  it("treats sizes, date stamps and tags as attributes, not identity", () => {
    const big = parseModelId("gpt-oss:120b");
    const small = parseModelId("gpt-oss:20b");
    assert.strictEqual(big.lineage, "gpt-oss");
    assert.strictEqual(small.lineage, "gpt-oss");
    assert.ok(big.size > small.size);

    const dated = parseModelId("deepseek-v4-pro:0813");
    assert.strictEqual(dated.lineage, "deepseek-pro");
    assert.strictEqual(dated.dated, "0813");
    assert.strictEqual(parseModelId("claude-sonnet-4-20250514").dated, "20250514");
    assert.strictEqual(parseModelId("glm-4-32b-0414-128k").lineage, "glm");
  });

  it("flags prereleases without changing the lineage", () => {
    const preview = parseModelId("hy4-preview");
    assert.strictEqual(preview.lineage, "hy");
    assert.strictEqual(preview.prerelease, true);
    assert.strictEqual(parseModelId("hy4").prerelease, false);
  });

  it("keeps restricted channels as separate lines", () => {
    const free = parseModelId("longcat-2.5-free");
    assert.strictEqual(free.lineage, "longcat-free");
    assert.strictEqual(free.restricted, true);
    assert.strictEqual(parseModelId("longcat-2.5").restricted, false);
  });

  it("keeps the organisation prefix of nested ids", () => {
    assert.strictEqual(parseModelId("moonshotai/kimi-k2.5").lineage, "moonshotai/kimi");
  });

  it("classifies small variants as fast and non-chat models as not chat", () => {
    assert.strictEqual(parseModelId("glm-5.3-flash").tier, "fast");
    assert.strictEqual(parseModelId("claude-haiku-5-5").tier, "fast");
    assert.strictEqual(parseModelId("glm-5.4").tier, "flagship");
    assert.strictEqual(parseModelId("text-embedding-3-large").chat, false);
    assert.strictEqual(parseModelId("glm-5.4").chat, true);
  });
});

describe("compareVersions", () => {
  it("orders numerically, not lexically", () => {
    assert.ok(compareVersions([5, 10], [5, 9]) > 0);
    assert.ok(compareVersions([4, 7], [5]) < 0);
    assert.strictEqual(compareVersions([5, 2], [5, 2]), 0);
  });

  it("treats a shorter prefix as older", () => {
    assert.ok(compareVersions([5], [5, 1]) < 0);
  });
});

describe("tierOf", () => {
  it("lets a known low price demote a model to fast", () => {
    const parsed = parseModelId("gpt-6-luna");
    assert.strictEqual(tierOf(parsed, { cost: 0.1 }), "fast");
    assert.strictEqual(tierOf(parsed, { cost: 2 }), "flagship");
  });

  it("ignores a zero price (subscription plans)", () => {
    assert.strictEqual(tierOf(parseModelId("glm-5.4"), { cost: 0 }), "flagship");
  });
});

describe("matchLineage", () => {
  it("matches exact names and * globs", () => {
    assert.ok(matchLineage("glm", "glm"));
    assert.ok(!matchLineage("glm", "glm-flash"));
    assert.ok(matchLineage("kimi*", "kimi-pro"));
    assert.ok(matchLineage("*-flash", "qwen-flash"));
    assert.ok(!matchLineage("glm.flash", "glm-flash"));
  });
});
