import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

type MigrationModule =
  typeof import("../migrations/migrate-runtime-bindings");

let testHome: string;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let migration: MigrationModule;
let configPath: string;

beforeAll(async () => {
  testHome = mkdtempSync(join(tmpdir(), "myagents-agent-runtime-migration-"));
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  process.env.HOME = testHome;
  process.env.USERPROFILE = testHome;
  const myAgentsDir = join(testHome, ".myagents");
  mkdirSync(myAgentsDir, { recursive: true });
  configPath = join(myAgentsDir, "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      defaultProviderId: "codex-sub",
      agents: [
        {
          id: "agent",
          name: "Agent",
          enabled: true,
          runtime: "builtin",
          providerId: "codex-sub",
          channels: [
            {
              id: "external",
              type: "feishu",
              enabled: true,
              overrides: {
                runtime: "claude-code",
                runtimeConfig: { source: "managed-provider" },
              },
            },
            {
              id: "managed",
              type: "feishu",
              enabled: true,
              overrides: {
                runtime: "codex",
                runtimeConfig: { source: "managed-provider" },
              },
            },
            {
              id: "invalid",
              type: "feishu",
              enabled: true,
              overrides: {
                runtimePreference: { family: "integrated", id: "pi" },
              },
            },
          ],
        },
        {
          id: "system", runtime: "codex", channels: [{ id: "inherited", overrides: { providerId: "codex-sub" } }],
        },
        {
          id: "invalid-agent",
          name: "Invalid",
          enabled: true,
          runtime: "builtin",
          runtimePreference: { family: "integrated", id: "pi" },
          channels: [],
        },
      ],
    }),
    "utf8",
  );
  writeFileSync(join(myAgentsDir, "projects.json"), JSON.stringify([
    { id: "p", name: "P", path: "/p", agentId: "agent", providerId: "codex-sub", model: "old" },
    { id: "other", name: "Other", path: "/other", providerId: "codex-sub", model: "old" },
  ]));
  vi.resetModules();
  migration = await import("../migrations/migrate-runtime-bindings");
});

afterAll(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  rmSync(testHome, { recursive: true, force: true });
});

describe("Agent Runtime preference migration", () => {
  it("migrates Agent settings while keeping dormant Channel fields intact", async () => {
    const original = JSON.parse(readFileSync(configPath, "utf8"));
    expect(await migration.migrateAgentRuntimePreferences()).toEqual({
      migratedAgents: 1,
      incompatibleAgentIds: ["invalid-agent"],
    });
    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      agentRuntimePreferenceSchemaVersion: number;
      agents: Array<Record<string, unknown>>;
    };
    expect(config.agentRuntimePreferenceSchemaVersion).toBe(3);
    expect(config).not.toHaveProperty("defaultProviderId");
    const projects = JSON.parse(readFileSync(join(testHome, ".myagents", "projects.json"), "utf8"));
    expect(projects[0]).not.toHaveProperty("providerId");
    expect(projects[0]).not.toHaveProperty("model");
    expect(projects[1]).toMatchObject({ providerId: "codex-sub", model: "old" });
    expect(config.agents[0]).toMatchObject({
      runtime: "codex",
      runtimePreference: { family: "managed-provider", id: "managed-codex" },
    });
    expect(config.agents.map(agent => agent.channels)).toEqual(original.agents.map((agent: Record<string, unknown>) => agent.channels));

    const configTime = statSync(configPath).mtimeMs;
    const projectTime = statSync(join(testHome, ".myagents", "projects.json")).mtimeMs;
    expect(await migration.migrateAgentRuntimePreferences()).toEqual({
      migratedAgents: 0,
      incompatibleAgentIds: [],
    });
    expect(statSync(configPath).mtimeMs).toBe(configTime);
    expect(statSync(join(testHome, ".myagents", "projects.json")).mtimeMs).toBe(projectTime);
  });

  it('pins the previous default before resetting it and preserves later developer choices', async () => {
    const inherited = { id: "implicit", providerId: "deepseek", model: "example", permissionMode: "approval-required",
      primarySessionId: "old-session", channels: [{ id: "bot", type: "feishu" }] };
    const fixedProvider = { id: "archived", providerId: "anthropic-api", permissionMode: "plan" };
    const keep = [
      { id: "sdk", runtime: "builtin" },
      { id: "sdk-pref", runtimePreference: { family: "integrated", id: "claude-agent-sdk" } },
      { id: "native", runtime: "codex", runtimeConfig: { source: "system-cli" } },
      { id: "managed", runtime: "codex", runtimePreference: { family: "managed-provider", id: "managed-codex" },
        runtimeConfig: { source: "managed-provider", model: "native" } },
      { id: "future", runtimePreference: { family: "integrated", id: "unknown" } },
    ];
    const original = { agentRuntimePreferenceSchemaVersion: 2, defaultIntegratedRuntime: "dsh",
      showDevTools: false, agents: [inherited, fixedProvider, ...keep] };
    writeFileSync(configPath, JSON.stringify(original));
    const projectPath = join(testHome, ".myagents", "projects.json");
    const projects = JSON.stringify([{ id: "p", agentId: "archived", archivedAt: "2026-01-01" }]);
    writeFileSync(projectPath, projects);
    const { snapshotForOwnedSession, snapshotForImSession } = await import("../utils/session-snapshot");
    const before = (await import("../utils/admin-config")).loadConfig();
    const { migratedAgents } = await migration.migrateAgentRuntimePreferences();
    expect(migratedAgents).toBe(2);
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    const dsh = { runtime: "dsh", runtimePreference: { family: "integrated", id: "dsh" } };
    expect(config).toMatchObject({ agentRuntimePreferenceSchemaVersion: 3, newAgentIntegratedRuntime: "claude-agent-sdk" });
    expect(config).not.toHaveProperty("defaultIntegratedRuntime");
    expect(config.agents).toEqual([{ ...inherited, ...dsh }, { ...fixedProvider, ...dsh }, ...keep]);
    expect(readFileSync(projectPath, "utf8")).toBe(projects);
    for (const snapshot of [snapshotForOwnedSession, snapshotForImSession]) {
      for (const i of [0, 1]) {
        const prior = snapshot(before.agents![i] as import("../../shared/types/agent").AgentConfig,
          { runtimePolicy: { defaultIntegratedRuntime: before.defaultIntegratedRuntime } });
        const after = snapshot(config.agents[i], { runtimePolicy: {} });
        expect(after.runtime).toBe(i === 0 ? "dsh" : "builtin");
        expect({ ...after, configSnapshotAt: null }).toEqual({ ...prior, configSnapshotAt: null });
      }
    }
    config.newAgentIntegratedRuntime = "dsh";
    writeFileSync(configPath, JSON.stringify(config));
    await migration.migrateAgentRuntimePreferences();
    expect(readFileSync(configPath, "utf8")).toBe(JSON.stringify(config));
  });

  it("retains the old default on write failure and pins it once when two processes retry", async () => {
    const original = JSON.stringify({
      agentRuntimePreferenceSchemaVersion: 2, defaultIntegratedRuntime: "dsh",
      agents: [{ id: "implicit", runtime: null }],
    });
    writeFileSync(configPath, original);
    const tmpPath = configPath + ".tmp";
    mkdirSync(tmpPath);
    try {
      await expect(migration.migrateAgentRuntimePreferences()).rejects.toThrow();
      expect(readFileSync(configPath, "utf8")).toBe(original);
    } finally {
      rmSync(tmpPath, { recursive: true });
    }
    const results = await Promise.all([
      migration.migrateAgentRuntimePreferences(), migration.migrateAgentRuntimePreferences(),
    ]);
    expect(results.map(result => result.migratedAgents).sort()).toEqual([0, 1]);
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    expect(config).toMatchObject({
      agentRuntimePreferenceSchemaVersion: 3, newAgentIntegratedRuntime: "claude-agent-sdk",
      agents: [{ id: "implicit", runtime: "dsh", runtimePreference: { family: "integrated", id: "dsh" } }],
    });
    expect(config).not.toHaveProperty("defaultIntegratedRuntime");
  });

  it.each([undefined, "claude-agent-sdk", "unknown"])("defaults to SDK for %s without changing DSH", async old => {
    writeFileSync(configPath, JSON.stringify({ agentRuntimePreferenceSchemaVersion: 2, defaultIntegratedRuntime: old,
      agents: [{ id: "implicit" }, { id: "explicit", runtime: "dsh" }] }));
    await migration.migrateAgentRuntimePreferences();
    expect(JSON.parse(readFileSync(configPath, "utf8")).agents).toEqual([
      { id: "implicit", runtime: "builtin", runtimePreference: { family: "integrated", id: "claude-agent-sdk" } },
      { id: "explicit", runtime: "dsh" },
    ]);
  });

  it("retries the Projects phase after conversion without losing user edits or cleaning ambiguous ownership", async () => {
    const projectsPath = join(testHome, ".myagents", "projects.json");
    writeFileSync(configPath, JSON.stringify({ agentRuntimePreferenceSchemaVersion: 1, defaultIntegratedRuntime: "dsh",
      agents: [...["one", "dup", "changed"].map(id => ({ id, name: id, enabled: true, runtime: "builtin", providerId: "codex-sub", model: "native" })), { id: "unset" }] }));
    writeFileSync(projectsPath, "{");
    await expect(migration.migrateAgentRuntimePreferences()).rejects.toThrow();
    const partial = JSON.parse(readFileSync(configPath, "utf8"));
    expect(partial.agentRuntimePreferenceSchemaVersion).toBe(1);
    expect(partial.defaultIntegratedRuntime).toBe("dsh");
    expect(partial.agents[3]).not.toHaveProperty("runtime");
    expect(partial.agents[0].runtimeConfig.model).toBe("native");
    const project = (id: string, agentId: string, providerId: string) => ({ id, agentId, name: id, path: "/"+id, providerId, model: "saved" });
    const rows = [project("a", "one", "codex-sub"), project("b", "dup", "codex-sub"), project("c", "dup", "codex-sub"), project("d", "changed", "deepseek")];
    writeFileSync(projectsPath, JSON.stringify(rows));
    await migration.migrateAgentRuntimePreferences();
    const completed = JSON.parse(readFileSync(configPath, "utf8"));
    expect(completed).toMatchObject({ agentRuntimePreferenceSchemaVersion: 3, newAgentIntegratedRuntime: "claude-agent-sdk" });
    expect(completed.agents[3]).toMatchObject({ runtime: "dsh" });
    const after = JSON.parse(readFileSync(projectsPath, "utf8"));
    expect(after[0]).not.toHaveProperty("providerId");
    expect(after.slice(1)).toEqual(rows.slice(1));
  });
});
