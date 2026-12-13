import { startGlobalSidecar } from '../../test/global-sidecar-fixture';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { REQUIRED_SYSTEM_SKILLS } from '../../shared/systemSkills';
import type { SkillItem, SkillsListResponse } from '../../shared/skillsTypes';

const OPTIONAL_SYSTEM_SKILL = 'prompt-writer';

function writeSkill(root: string, name: string, extraFrontmatter = ''): void {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${name}\n${extraFrontmatter ? `${extraFrontmatter}\n` : ''}---\n\n# ${name}\n`,
  );
}

function byFolder(skills: SkillItem[], folderName: string): SkillItem {
  const skill = skills.find(candidate => candidate.folderName === folderName);
  if (!skill) throw new Error(`Missing skill ${folderName}`);
  return skill;
}

describe('required system skill API contract', () => {
  it('targets the selected project without writing to the original session directory', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'myagents-skill-target-'));
    const home = join(scratch, 'home');
    const original = join(realpathSync(scratch), 'original');
    const agentDir = join(realpathSync(scratch), 'selected');
    for (const dir of [home, original, agentDir, join(scratch, 'tmp')]) mkdirSync(dir);
    let stopSidecar: (() => Promise<void>) | undefined;
    try {
      const { baseUrl, stop } = await startGlobalSidecar(scratch, home, original);
      stopSidecar = stop;
      const post = async (route: string, data: object) => {
        const response = await fetch(baseUrl + route, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ scope: 'project', agentDir, ...data }),
        });
        return response.json();
      };
      writeSkill(scratch, 'local-import');
      expect(await post('/api/skill/import-folder', { folderPath: join(scratch, 'local-import') })).toMatchObject({ success: true });
      expect(await post('/api/skill/upload', {
        filename: 'source.md', content: Buffer.from('# Uploaded').toString('base64'),
      })).toMatchObject({ success: true, folderName: 'Uploaded' });
      // Check the actual spelling even on case-insensitive filesystems.
      expect(readdirSync(join(agentDir, '.claude', 'skills'))).toContain('Uploaded');
      expect(await post('/api/command-item/create', { name: 'review' })).toMatchObject({ success: true });
      for (const path of ['skills/local-import/SKILL.md', 'skills/Uploaded/SKILL.md', 'commands/review.md']) {
        expect(existsSync(join(agentDir, '.claude', path)), path).toBe(true);
        expect(existsSync(join(original, '.claude', path)), path).toBe(false);
      }
      expect(await post('/api/command-item/create', { name: 'missing', agentDir: join(scratch, 'missing') })).toMatchObject({ success: false });
      expect(existsSync(join(original, '.claude/commands/missing.md'))).toBe(false);
    } finally {
      await stopSidecar?.();
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 45_000);

  it('projects ownership/required state, rejects required disables, and normalizes legacy config', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'myagents-required-skills-'));
    const home = join(scratch, 'home');
    const workspace = join(realpathSync(scratch), 'workspace');
    const userSkills = join(home, '.myagents', 'skills');
    const projectSkills = join(workspace, '.claude', 'skills');
    const configPath = join(home, '.myagents', 'skills-config.json');
    mkdirSync(userSkills, { recursive: true });
    mkdirSync(projectSkills, { recursive: true });
    mkdirSync(join(scratch, 'tmp'), { recursive: true });

    for (const name of [...REQUIRED_SYSTEM_SKILLS, OPTIONAL_SYSTEM_SKILL, 'cuse', 'tool-creator', 'user-skill']) {
      writeSkill(userSkills, name);
    }
    writeSkill(projectSkills, 'local-skill');
    writeFileSync(join(home, '.myagents', 'config.json'), JSON.stringify({ agents: [{ id: 'agent-1', path: workspace }] }));
    writeFileSync(join(home, '.myagents', 'projects.json'), JSON.stringify([{ id: 'project-1', path: workspace, agentId: 'agent-1' }]));
    writeSkill(userSkills, OPTIONAL_SYSTEM_SKILL, 'author: Legacy Author');
    writeSkill(userSkills, 'user-skill', 'metadata:\n  author: Standard Author\n  version: "1.0"');
    mkdirSync(join(userSkills, 'damaged-skill'), { recursive: true });
    writeFileSync(join(userSkills, 'damaged-skill', 'SKILL(1).md'), 'preserved backup');
    symlinkSync(
      join(userSkills, 'damaged-skill'),
      join(projectSkills, 'damaged-skill'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    writeSkill(userSkills, 'warning-skill');
    const claudeSkills = join(home, '.claude', 'skills');
    writeSkill(claudeSkills, 'fresh-one');
    writeSkill(claudeSkills, 'fresh-two');
    writeSkill(claudeSkills, 'user-skill');
    writeFileSync(join(userSkills, 'warning-skill', 'SKILL (2).md'), 'preserved sibling');
    // Same folder name at project scope is user-owned and must not inherit the
    // global system lifecycle flags.
    writeSkill(projectSkills, 'myagents-cli');
    writeFileSync(configPath, JSON.stringify({
      seeded: [],
      disabled: [...REQUIRED_SYSTEM_SKILLS, OPTIONAL_SYSTEM_SKILL, 'user-skill'],
      generation: 0,
    }, null, 2));

    let stopSidecar: (() => Promise<void>) | undefined;
    try {
      const { baseUrl, output, stop } = await startGlobalSidecar(scratch, home, workspace);
      stopSidecar = stop;

      // AUTH-02: this is a real Global process, not a synthetic Session shell.
      // Wrong-role turn routes fail before parsing their body, while one-shot
      // SDK utility routes remain mounted (the empty payload is rejected by
      // the real provider handler rather than by the role gate).
      expect(output).not.toContain('[startup] initializeAgent done');
      const wrongRoleTurn = await fetch(`${baseUrl}/chat/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(wrongRoleTurn.status).toBe(404);
      const providerUtility = await fetch(`${baseUrl}/api/provider/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(providerUtility.status).toBe(400);
      const oauthUtility = await fetch(`${baseUrl}/api/mcp/oauth/discover`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(oauthUtility.status).toBe(400);

      const userResponse = await fetch(`${baseUrl}/api/skills?scope=user`);
      expect(userResponse.ok).toBe(true);
      const userBody = await userResponse.json() as SkillsListResponse;
      expect(userBody.success).toBe(true);
      const preview = await (await fetch(`${baseUrl}/api/skill/sync-check`)).json() as { folders: string[] };
      expect(preview.folders).toEqual(['fresh-one', 'fresh-two']);
      expect((await fetch(`${baseUrl}/api/skill/sync-from-claude`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      })).status).toBe(400);
      expect((await fetch(`${baseUrl}/api/skill/sync-check`).then(response => response.json()) as { folders: string[] }).folders).toEqual(preview.folders);
      writeSkill(claudeSkills, 'new-after-preview');
      const staleCommit = await fetch(`${baseUrl}/api/skill/sync-from-claude`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedFolders: preview.folders, folders: ['fresh-one'] }),
      });
      expect(staleCommit.status).toBe(409);
      const freshPreview = await (await fetch(`${baseUrl}/api/skill/sync-check`)).json() as { folders: string[] };
      const committed = await (await fetch(`${baseUrl}/api/skill/sync-from-claude`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedFolders: freshPreview.folders, folders: ['fresh-one'] }),
      })).json() as { success: boolean; syncedFolders: string[] };
      expect(committed).toMatchObject({ success: true, syncedFolders: ['fresh-one'] });
      const imported = await (await fetch(`${baseUrl}/api/skills?scope=user`)).json() as SkillsListResponse;
      expect(byFolder(imported.skills, 'fresh-one')).toMatchObject({ enabled: false });
      expect(imported.skills.some(skill => skill.folderName === 'fresh-two')).toBe(false);
      expect((JSON.parse(readFileSync(configPath, 'utf8')) as { disabled: string[] }).disabled).toContain('fresh-one');
      const missingToggle = await fetch(`${baseUrl}/api/skill/toggle-enable`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderName: 'does-not-exist', enabled: true }),
      });
      expect(missingToggle.status).toBe(404);
      const toolCreatorEnable = await fetch(`${baseUrl}/api/skill/toggle-enable`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderName: 'tool-creator', enabled: true }),
      });
      expect(toolCreatorEnable.status).toBe(409);
      expect(byFolder((await (await fetch(`${baseUrl}/api/skills?scope=user`)).json() as SkillsListResponse).skills, 'tool-creator').enabled).toBe(false);
      const projectToggle = await fetch(`${baseUrl}/api/project-capability/toggle`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentDir: workspace, capabilityId: 'project:skill:local-skill', enabled: false }),
      });
      expect(projectToggle.ok, await projectToggle.text()).toBe(true);
      const projectList = await (await fetch(`${baseUrl}/api/skills?scope=project&agentDir=${encodeURIComponent(workspace)}`)).json() as SkillsListResponse;
      expect(byFolder(projectList.skills, 'local-skill').enabled).toBe(false);
      for (const name of REQUIRED_SYSTEM_SKILLS) {
        expect(byFolder(userBody.skills, name)).toMatchObject({
          scope: 'user',
          systemOwned: true,
          required: true,
          enabled: true,
        });
      }
      expect(byFolder(userBody.skills, OPTIONAL_SYSTEM_SKILL)).toMatchObject({
        author: 'Legacy Author',
        systemOwned: true,
        required: false,
        enabled: false,
      });
      expect(byFolder(userBody.skills, 'user-skill')).toMatchObject({
        author: 'Standard Author',
        systemOwned: false,
        required: false,
        enabled: false,
      });
      expect(userBody.skills.some(skill => skill.folderName === 'damaged-skill')).toBe(false);
      expect(byFolder(userBody.skills, 'warning-skill')).toMatchObject({ enabled: true });
      expect(userBody.integrityIssues).toEqual(expect.arrayContaining([
        expect.objectContaining({
          folderName: 'damaged-skill',
          reason: 'missing_canonical_entry',
          severity: 'blocked',
        }),
        expect.objectContaining({
          folderName: 'warning-skill',
          reason: 'reserved_entry_sibling',
          severity: 'warning',
        }),
      ]));

      const detailResponse = await fetch(`${baseUrl}/api/skill/user-skill?scope=user`);
      expect(detailResponse.ok).toBe(true);
      const detailBody = await detailResponse.json() as {
        success: boolean;
        skill: {
          systemOwned: boolean;
          required: boolean;
          frontmatter: Record<string, unknown>;
          body: string;
        };
      };
      expect(detailBody.skill).toMatchObject({ systemOwned: false, required: false });
      expect(detailBody.skill.frontmatter).toMatchObject({
        author: 'Standard Author',
        metadata: { author: 'Standard Author', version: '1.0' },
      });

      const saveResponse = await fetch(`${baseUrl}/api/skill/user-skill`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: 'user',
          frontmatter: detailBody.skill.frontmatter,
          body: detailBody.skill.body,
        }),
      });
      expect(saveResponse.ok).toBe(true);
      const savedSkill = readFileSync(join(userSkills, 'user-skill', 'SKILL.md'), 'utf8');
      expect(savedSkill).not.toMatch(/^author:/m);
      expect(savedSkill).toContain('metadata:\n  author: "Standard Author"\n  version: "1.0"');

      const systemDetailResponse = await fetch(`${baseUrl}/api/skill/myagents-task-alignment?scope=user`);
      expect(systemDetailResponse.ok).toBe(true);
      const systemDetailBody = await systemDetailResponse.json() as {
        skill: { systemOwned: boolean; required: boolean };
      };
      expect(systemDetailBody.skill).toMatchObject({ systemOwned: true, required: true });

      const systemSkillBefore = readFileSync(join(userSkills, 'myagents-task-alignment', 'SKILL.md'), 'utf8');
      const systemSaveResponse = await fetch(`${baseUrl}/api/skill/myagents-task-alignment`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: 'user',
          frontmatter: { name: 'myagents-task-alignment', description: 'changed' },
          body: 'changed',
        }),
      });
      expect(systemSaveResponse.status).toBe(409);
      expect(await systemSaveResponse.json()).toMatchObject({
        success: false,
        code: 'SYSTEM_SKILL_READ_ONLY',
      });
      expect(readFileSync(join(userSkills, 'myagents-task-alignment', 'SKILL.md'), 'utf8')).toBe(systemSkillBefore);

      const systemDeleteResponse = await fetch(`${baseUrl}/api/skill/myagents-task-alignment?scope=user`, {
        method: 'DELETE',
      });
      expect(systemDeleteResponse.status).toBe(409);
      expect(await systemDeleteResponse.json()).toMatchObject({
        success: false,
        code: 'SYSTEM_SKILL_READ_ONLY',
      });
      expect(readFileSync(join(userSkills, 'myagents-task-alignment', 'SKILL.md'), 'utf8')).toBe(systemSkillBefore);

      const caseVariantSystemSaveResponse = await fetch(`${baseUrl}/api/skill/MYAGENTS-TASK-ALIGNMENT`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: 'user',
          frontmatter: { name: 'MYAGENTS-TASK-ALIGNMENT', description: 'changed' },
          body: 'changed',
        }),
      });
      expect(caseVariantSystemSaveResponse.status).toBe(409);
      expect(await caseVariantSystemSaveResponse.json()).toMatchObject({
        success: false,
        code: 'SYSTEM_SKILL_READ_ONLY',
      });
      const caseVariantSystemDeleteResponse = await fetch(`${baseUrl}/api/skill/MYAGENTS-TASK-ALIGNMENT?scope=user`, {
        method: 'DELETE',
      });
      expect(caseVariantSystemDeleteResponse.status).toBe(409);
      expect(await caseVariantSystemDeleteResponse.json()).toMatchObject({
        success: false,
        code: 'SYSTEM_SKILL_READ_ONLY',
      });
      expect(readFileSync(join(userSkills, 'myagents-task-alignment', 'SKILL.md'), 'utf8')).toBe(systemSkillBefore);

      const optionalSystemDetailResponse = await fetch(`${baseUrl}/api/skill/${OPTIONAL_SYSTEM_SKILL}?scope=user`);
      expect(optionalSystemDetailResponse.ok).toBe(true);
      expect(await optionalSystemDetailResponse.json()).toMatchObject({
        skill: { systemOwned: true, required: false },
      });
      const optionalSystemSaveResponse = await fetch(`${baseUrl}/api/skill/${OPTIONAL_SYSTEM_SKILL}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: 'user',
          frontmatter: { name: OPTIONAL_SYSTEM_SKILL, description: 'changed' },
          body: 'changed',
        }),
      });
      expect(optionalSystemSaveResponse.status).toBe(409);
      expect(await optionalSystemSaveResponse.json()).toMatchObject({
        success: false,
        code: 'SYSTEM_SKILL_READ_ONLY',
      });

      const projectResponse = await fetch(`${baseUrl}/api/skills?scope=project`);
      const projectBody = await projectResponse.json() as SkillsListResponse;
      expect(byFolder(projectBody.skills, 'myagents-cli')).toMatchObject({
        scope: 'project',
        systemOwned: false,
        required: false,
        enabled: true,
      });
      expect(projectBody.skills.some(skill => skill.folderName === 'damaged-skill')).toBe(false);

      const projectSystemNameDetailResponse = await fetch(`${baseUrl}/api/skill/myagents-cli?scope=project`);
      expect(projectSystemNameDetailResponse.ok).toBe(true);
      const projectSystemNameDetail = await projectSystemNameDetailResponse.json() as {
        skill: { systemOwned: boolean; required: boolean; frontmatter: Record<string, unknown>; body: string };
      };
      expect(projectSystemNameDetail.skill).toMatchObject({ systemOwned: false, required: false });
      const projectSystemNameSave = await fetch(`${baseUrl}/api/skill/myagents-cli`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: 'project',
          frontmatter: projectSystemNameDetail.skill.frontmatter,
          body: `${projectSystemNameDetail.skill.body}\nProject-local edit.`,
        }),
      });
      expect(projectSystemNameSave.ok).toBe(true);
      expect(readFileSync(join(projectSkills, 'myagents-cli', 'SKILL.md'), 'utf8')).toContain('Project-local edit.');

      // Cuse is maintained by the app but its discovery remains user-controlled.
      expect(byFolder(userBody.skills, 'cuse')).toMatchObject({
        systemOwned: true, required: false, enabled: true,
      });
      for (const enabled of [false, true]) {
        const response = await fetch(`${baseUrl}/api/skill/toggle-enable`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ folderName: 'cuse', enabled }),
        });
        expect(response.ok).toBe(true);
        const listed = await (await fetch(`${baseUrl}/api/skills?scope=user`)).json() as SkillsListResponse;
        expect(byFolder(listed.skills, 'cuse')).toMatchObject({ systemOwned: true, required: false, enabled });
        const persisted = JSON.parse(readFileSync(configPath, 'utf8')) as { disabled: string[] };
        expect(persisted.disabled.includes('cuse')).toBe(!enabled);
      }

      const baselineConfig = readFileSync(configPath, 'utf8');
      for (const folderName of REQUIRED_SYSTEM_SKILLS) {
        const response = await fetch(`${baseUrl}/api/skill/toggle-enable`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ folderName, enabled: false }),
        });
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ success: false });
        expect(readFileSync(configPath, 'utf8')).toBe(baselineConfig);
      }

      // Reintroduce stale required entries and prove the next ordinary write
      // canonicalizes only those entries while preserving optional disables.
      const current = JSON.parse(readFileSync(configPath, 'utf8')) as {
        seeded: string[];
        disabled: string[];
        generation: number;
      };
      writeFileSync(configPath, JSON.stringify({
        ...current,
        disabled: [...REQUIRED_SYSTEM_SKILLS, OPTIONAL_SYSTEM_SKILL],
      }, null, 2));
      const optionalResponse = await fetch(`${baseUrl}/api/skill/toggle-enable`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderName: 'user-skill', enabled: false }),
      });
      expect(optionalResponse.ok).toBe(true);
      const normalized = JSON.parse(readFileSync(configPath, 'utf8')) as { disabled: string[] };
      expect(normalized.disabled).toEqual([OPTIONAL_SYSTEM_SKILL, 'user-skill']);
    } finally {
      await stopSidecar?.();
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 45_000);
});
