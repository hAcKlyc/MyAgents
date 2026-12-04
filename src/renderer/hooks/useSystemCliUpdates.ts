import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';

import { useToast } from '@/components/Toast';
import { RUNTIME_PRESENTATION } from '@/components/runtimePresentation';
import type { RuntimeDetections } from '../../shared/types/runtime';

export type SystemCli = 'claude-code' | 'antigravity' | 'codex';

interface InstallationVersion {
  path: string;
  version: string;
  observation: string;
}

type Versions = Partial<Record<SystemCli, InstallationVersion>>;

type UpdateResult = { installation?: InstallationVersion } & (
  | { status: 'updated' | 'changed'; detail: string }
  | { status: 'latest' | 'unchanged' | 'version-unavailable' | 'target-changed' | 'missing' | 'in-progress' }
  | { status: 'terminal-required'; detail: 'claude-launcher' | 'antigravity-launcher' | 'codex-npm-target' }
  | { status: 'failed'; detail: 'network' | 'permission' | 'locked' | 'interactive' | 'command' }
);

export interface SystemCliUpdates {
  versions?: Versions;
  updating: ReadonlySet<SystemCli>;
  onOpenChange: (open: boolean) => void;
  update: (cli: SystemCli, observation: string) => void;
}

export function useSystemCliUpdates(detections: RuntimeDetections, detecting: boolean, retry: () => void): SystemCliUpdates {
  const { t } = useTranslation('chat');
  const toast = useToast();
  const [versionRequest, setVersionRequest] = useState(0);
  const [versions, setVersions] = useState<Versions>();
  const readbackGeneration = useRef(0);
  const active = useRef(new Set<SystemCli>());
  const [updating, setUpdating] = useState<ReadonlySet<SystemCli>>(() => new Set());

  useEffect(() => {
    if (!versionRequest || detecting || !Object.values(detections).some(item => item.path)) return;
    let cancelled = false;
    const generation = readbackGeneration.current;
    const publish = (result: Versions) => {
      if (!cancelled && readbackGeneration.current === generation) setVersions(result);
    };
    void invoke<Versions>('cmd_system_cli_versions').then(publish, () => publish({}));
    return () => { cancelled = true; };
  }, [detections, detecting, versionRequest]);

  const onOpenChange = useCallback((open: boolean) => {
    if (open) setVersionRequest(request => request + 1);
  }, []);

  const update = useCallback((cli: SystemCli, observation: string) => {
    if (active.current.has(cli)) return;
    active.current.add(cli);
    setUpdating(new Set(active.current));
    const name = RUNTIME_PRESENTATION[cli].name;
    void invoke<UpdateResult>('cmd_update_system_cli', { cli, observation }).then(result => {
      if (result.status !== 'in-progress' && result.status !== 'terminal-required') {
        readbackGeneration.current += 1;
        setVersions(current => ({ ...current, [cli]: result.installation }));
        retry();
      }
      switch (result.status) {
        case 'updated':
        case 'changed':
          toast.success(t(`runtime.cliUpdate.${result.status}`, { name, version: result.detail }));
          break;
        case 'terminal-required':
          toast.warning(t('runtime.cliUpdate.terminalRequired', {
            name, reason: t(`runtime.cliUpdate.reason.${result.detail}`),
          }));
          break;
        case 'failed':
          toast.error(t(result.installation ? 'runtime.cliUpdate.failedVersion' : 'runtime.cliUpdate.failed', {
            name, reason: t(`runtime.cliUpdate.reason.${result.detail}`), version: result.installation?.version,
          }));
          break;
        case 'missing':
          toast.error(t('runtime.cliUpdate.missing', { name }));
          break;
        case 'target-changed':
        case 'version-unavailable':
          toast.warning(t(`runtime.cliUpdate.${result.status}`, { name }));
          break;
        default:
          toast.info(t(`runtime.cliUpdate.${result.status}`, { name }));
      }
    }, () => {
      toast.error(t('runtime.cliUpdate.failed', { name, reason: t('runtime.cliUpdate.reason.command') }));
      retry();
    }).finally(() => {
      active.current.delete(cli);
      setUpdating(new Set(active.current));
    });
  }, [retry, t, toast]);

  return { versions, updating, onOpenChange, update };
}
