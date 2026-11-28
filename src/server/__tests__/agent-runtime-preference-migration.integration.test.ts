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
    expect(config.agentRuntimePreferenceSchemaVersion).toBe(2);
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

  it("retries the Projects phase after conversion without losing user edits or cleaning ambiguous ownership", async () => {
    const projectsPath = join(testHome, ".myagents", "projects.json");
    writeFileSync(configPath, JSON.stringify({ agentRuntimePreferenceSchemaVersion: 1,
      agents: ["one", "dup", "changed"].map(id => ({ id, name: id, enabled: true, runtime: "builtin", providerId: "codex-sub", model: "native" })) }));
    writeFileSync(projectsPath, "{");
    await expect(migration.migrateAgentRuntimePreferences()).rejects.toThrow();
    const partial = JSON.parse(readFileSync(configPath, "utf8"));
    expect(partial.agentRuntimePreferenceSchemaVersion).toBe(1);
    expect(partial.agents[0].runtimeConfig.model).toBe("native");
    const project = (id: string, agentId: string, providerId: string) => ({ id, agentId, name: id, path: "/"+id, providerId, model: "saved" });
    const rows = [project("a", "one", "codex-sub"), project("b", "dup", "codex-sub"), project("c", "dup", "codex-sub"), project("d", "changed", "deepseek")];
    writeFileSync(projectsPath, JSON.stringify(rows));
    await migration.migrateAgentRuntimePreferences();
    const after = JSON.parse(readFileSync(projectsPath, "utf8"));
    expect(after[0]).not.toHaveProperty("providerId");
    expect(after.slice(1)).toEqual(rows.slice(1));
  });
});
