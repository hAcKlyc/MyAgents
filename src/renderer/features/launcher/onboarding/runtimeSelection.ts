import { resolveDefaultWorkspaceProject } from '@/components/launcher/WorkspaceSelector';
import { isDetectedRuntimeReady, runtimeChoicePatch } from '@/components/runtimePresentation';
import { loadAppConfig, loadProjects } from '@/config/configService';
import { getAgentById, patchAgentConfig } from '@/config/services/agentConfigService';
import { type AppConfig, type Project, isProjectActiveForUser } from '@/config/types';
import {
  AGENT_RUNTIME_DISTRIBUTION_POLICY,
  isRuntimeAllowedByDistribution,
} from '../../../../shared/integrated-runtimes/distribution-policy';
import { resolveAgentRuntimeSelection, type RuntimeDetections } from '../../../../shared/types/runtime';
import { agentUsesManagedCodexProvider } from '../../../../shared/providerExecution';
import { workspacePathsEqual } from '../../../../shared/workspacePath';

export const localOptions = (['claude-code', 'antigravity', 'codex'] as const).filter((id) =>
  isRuntimeAllowedByDistribution(AGENT_RUNTIME_DISTRIBUTION_POLICY, id),
);
type LocalOption = (typeof localOptions)[number];
export type Choice = 'builtin' | LocalOption;

export function guideWorkspace(config: AppConfig, projects: readonly Project[]) {
  const visible = projects.filter(isProjectActiveForUser);
  const project = config.defaultWorkspaceProjectId
    ? visible.find((item) => item.id === config.defaultWorkspaceProjectId)
    : config.defaultWorkspacePath
      ? visible.find((item) => workspacePathsEqual(item.path, config.defaultWorkspacePath))
      : resolveDefaultWorkspaceProject(visible);
  if (!project?.agentId || project.purpose === 'team-ai') return null;
  const agent = getAgentById(config, project.agentId);
  if (!agent) return null;
  const runtime = resolveAgentRuntimeSelection(agent, config.defaultIntegratedRuntime);
  const managed = agentUsesManagedCodexProvider(agent);
  return { project, agentId: project.agentId, runtime, managed };
}

export type GuideWorkspace = NonNullable<ReturnType<typeof guideWorkspace>>;

export function sameGuideWorkspace(a: GuideWorkspace | null, b: GuideWorkspace | null) {
  return (
    a?.project.id === b?.project.id &&
    a?.agentId === b?.agentId &&
    a?.runtime === b?.runtime &&
    a?.managed === b?.managed
  );
}

export function initialChoice(
  target: GuideWorkspace | null,
  detections: RuntimeDetections,
  manual: Choice | null,
  detecting: boolean,
  failed: boolean,
): Choice | null {
  if (manual === 'builtin') return manual;
  if (detecting) return null;
  const available = localOptions.filter((id) => !failed && isDetectedRuntimeReady(detections[id]));
  if (manual) return available.includes(manual) ? manual : null;
  // Never silently replace a previous explicit runtime with a different CLI.
  if (target && target.runtime !== 'builtin') {
    return available.find((id) => !target.managed && target.runtime === id) ?? null;
  }
  return available[0] ?? 'builtin';
}

/** The active Launcher selection may be a temporary override. Re-read both
 * authorities on confirmation, including the project -> agent relationship. */
export async function applyGuideChoice(expected: GuideWorkspace, choice: Choice) {
  const [config, projects] = await Promise.all([loadAppConfig(), loadProjects()]);
  const current = guideWorkspace(config, projects);
  if (!current || !sameGuideWorkspace(expected, current)) return 'changed';

  if (current.runtime !== choice || current.managed) {
    const saved = await patchAgentConfig(current.agentId, runtimeChoicePatch(choice), {
      matchesTarget: (latest, workspaces) => sameGuideWorkspace(expected, guideWorkspace(latest, workspaces)),
    });
    if (!saved) return 'changed';
  }
  return 'saved';
}
