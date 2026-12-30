import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AUTO_MODEL,
  discoverCatalog,
  getAllowedEfforts,
  getEffortOptions,
  getSelectableModels,
  probeCodexAppServerModels,
  resolveTargetModel,
  syncCatalog,
} from "../src/catalog.mjs";

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-router-catalog-"));
  const home = path.join(root, "home");
  const routerHome = path.join(root, "router");
  fs.mkdirSync(home, { recursive: true });
  const env = {
    ...process.env,
    HOME: home,
    AGENT_ROUTER_HOME: routerHome,
  };
  delete env.CODEX_HOME;
  delete env.CLAUDE_CONFIG_DIR;
  return { root, home, routerHome, env };
}

test("falls back gracefully when Codex and Claude local caches do not exist", () => {
  const { root, env } = makeSandbox();
  try {
    const cat = discoverCatalog({ env });
    assert.equal(cat.codex.source, "fallback");
    assert.equal(cat.codex.defaultModel, null);
    assert.ok(cat.codex.models.includes("gpt-6.3-astra"));
    assert.ok(cat.codex.allEfforts.includes("ultra"));
    assert.ok(cat.codex.allEfforts.includes("persistent"));

    assert.equal(cat.claude.source, "fallback");
    assert.equal(cat.claude.defaultModel, "opus");
    assert.deepEqual(cat.claude.models, ["opus", "sonnet", "fable"]);
    assert.ok(cat.claude.allEfforts.includes("xhigh"));

    assert.deepEqual(resolveTargetModel("codex", AUTO_MODEL, cat), {
      configured: "auto",
      resolved: null,
      isAuto: true,
      source: "fallback",
    });
    assert.deepEqual(resolveTargetModel("claude", AUTO_MODEL, cat), {
      configured: "auto",
      resolved: "opus",
      isAuto: true,
      source: "fallback",
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("discovers live Codex models_cache.json and Claude model-catalog with per-model efforts", () => {
  const { root, home, env } = makeSandbox();
  try {
    const codexDir = path.join(home, ".codex");
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexDir, "config.toml"),
      'model = "gpt-6.2-sol"\nmodel_reasoning_effort = "xhigh"\n'
    );
    fs.writeFileSync(
      path.join(codexDir, "models_cache.json"),
      JSON.stringify({
        fetched_at: "2026-12-30T06:00:00Z",
        models: [
          {
            slug: "gpt-hidden",
            visibility: "hide",
            priority: 0,
            supported_reasoning_levels: [{ effort: "high" }],
          },
          {
            slug: "gpt-6.2-sol",
            visibility: "list",
            priority: 3,
            default_reasoning_level: "low",
            supported_reasoning_levels: [
              { effort: "low" },
              { effort: "medium" },
              { effort: "high" },
              { effort: "xhigh" },
              { effort: "max" },
              { effort: "ultra" },
            ],
          },
          {
            slug: "gpt-6.4-nova",
            visibility: "list",
            priority: 1,
            default_reasoning_level: "medium",
            supported_reasoning_levels: [
              { effort: "low" },
              { effort: "medium" },
              { effort: "high" },
              { effort: "xhigh" },
              { effort: "max" },
              { effort: "ultra" },
              { effort: "persistent" },
              { effort: "hyper" },
            ],
          },
        ],
      })
    );

    const claudeDir = path.join(home, ".claude", "cache", "model-catalog");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, "abc-cc.badges.json"),
      JSON.stringify({ version: 2, fetchedAt: 9999999999999, catalog: { config: { models: [] } } })
    );
    fs.writeFileSync(
      path.join(claudeDir, "abc-cc.json"),
      JSON.stringify({
        version: 2,
        fetchedAt: 1798592429397,
        catalog: {
          surface: "cc",
          config: {
            id: "cc",
            models: [
              {
                id: "claude-opus-5-7",
                section: "main",
                runtime: { effort_levels: ["low", "medium", "high", "xhigh", "max", "deep"], default_effort: "medium" },
              },
              {
                id: "claude-fable-5-3",
                section: "main",
                runtime: { effort_levels: ["low", "medium", "high", "xhigh", "max"], default_effort: "high" },
              },
              {
                id: "claude-opus-5-5",
                section: "overflow",
                runtime: { effort_levels: ["low", "medium", "high"], default_effort: "medium" },
              },
            ],
          },
        },
      })
    );

    const cat = discoverCatalog({ env });
    assert.equal(cat.codex.source, "codex-cache");
    // Follows upstream priority=1 flagship, NOT stale config.toml (gpt-6.2-sol)
    assert.equal(cat.codex.defaultModel, "gpt-6.4-nova");
    assert.equal(cat.codex.cliConfiguredModel, "gpt-6.2-sol");
    assert.deepEqual(cat.codex.models, ["gpt-6.4-nova", "gpt-6.2-sol"]);
    assert.ok(!cat.codex.models.includes("gpt-hidden"));
    assert.ok(getEffortOptions("codex", "auto", cat).includes("hyper"));
    assert.ok(!getEffortOptions("codex", "gpt-6.2-sol", cat).includes("hyper"));
    assert.ok(getAllowedEfforts("codex", cat).includes("hyper"));

    assert.equal(cat.claude.source, "claude-cache");
    assert.equal(cat.claude.defaultModel, "claude-opus-5-7");
    assert.deepEqual(cat.claude.models, ["claude-opus-5-7", "claude-fable-5-3"]);
    assert.ok(getEffortOptions("claude", "auto", cat).includes("deep"));
    assert.deepEqual(getEffortOptions("claude", "claude-opus-5-5", cat), ["low", "medium", "high"]);
    assert.ok(getAllowedEfforts("claude", cat).includes("deep"));

    const selectable = getSelectableModels("codex", { customModels: { codex: ["my-finetune"] }, codex: { model: "auto" } }, cat);
    assert.deepEqual(selectable, ["auto", "gpt-6.4-nova", "gpt-6.2-sol", "my-finetune"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("probeCodexAppServerModels handles pagination and syncCatalog persists fresher RPC snapshot", async () => {
  const { root, home, env } = makeSandbox();
  try {
    // Seed an older local models_cache.json
    const codexDir = path.join(home, ".codex");
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexDir, "models_cache.json"),
      JSON.stringify({
        fetched_at: "2026-01-01T00:00:00Z",
        models: [{ slug: "gpt-6.1-old", visibility: "list", priority: 1, supported_reasoning_levels: [{ effort: "high" }] }],
      })
    );

    const fakeSpawn = () => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      let closed = false;
      const emit = (obj) => {
        if (!closed) proc.stdout.emit("data", Buffer.from(`${JSON.stringify(obj)}\n`, "utf8"));
      };
      proc.kill = () => {
        if (closed) return;
        closed = true;
        proc.emit("close", 0, null);
      };
      let buf = "";
      proc.stdin = {
        write(chunk) {
          buf += chunk.toString("utf8");
          for (;;) {
            const nl = buf.indexOf("\n");
            if (nl === -1) break;
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            const msg = JSON.parse(line);
            if (msg.method === "initialize") {
              queueMicrotask(() => emit({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "fake" } }));
            } else if (msg.method === "model/list") {
              queueMicrotask(() => {
                if (!msg.params?.cursor) {
                  emit({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: {
                      data: [
                        {
                          model: "gpt-6.5-flagship",
                          isDefault: true,
                          hidden: false,
                          defaultReasoningEffort: "medium",
                          supportedReasoningEfforts: [
                            { reasoningEffort: "low" },
                            { reasoningEffort: "high" },
                            { reasoningEffort: "persistent" },
                          ],
                        },
                      ],
                      nextCursor: "page2",
                    },
                  });
                } else {
                  emit({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: {
                      data: [
                        {
                          model: "gpt-6.3-astra",
                          isDefault: false,
                          hidden: false,
                          supportedReasoningEfforts: [{ reasoningEffort: "high" }],
                        },
                      ],
                      nextCursor: null,
                    },
                  });
                }
              });
            }
          }
        },
        end() {},
      };
      return proc;
    };

    const probed = await probeCodexAppServerModels({ env, spawnImpl: fakeSpawn });
    assert.equal(probed.defaultModel, "gpt-6.5-flagship");
    assert.deepEqual(probed.models, ["gpt-6.5-flagship", "gpt-6.3-astra"]);

    const synced = await syncCatalog({ env, probeCodex: true, spawnImpl: fakeSpawn });
    assert.equal(synced.probedCodex, true);
    assert.equal(synced.catalog.codex.source, "codex-rpc");
    assert.equal(synced.catalog.codex.defaultModel, "gpt-6.5-flagship");

    // Subsequent sync-free discovery picks the fresher RPC snapshot over the stale models_cache.json
    const fresh = discoverCatalog({ env });
    assert.equal(fresh.codex.source, "codex-rpc");
    assert.equal(fresh.codex.defaultModel, "gpt-6.5-flagship");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
