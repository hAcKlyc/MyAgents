export interface SettingsUpdaterBinding {
  updateReady: boolean;
  updateVersion: string | null;
  updateChecking: boolean;
  updateDownloading: boolean;
  updateInstalling: boolean;
  updatePreparing: boolean;
  onCheckForUpdate: () => Promise<import('@/hooks/useUpdater').CheckUpdateResult>;
  updateProgress?: import('@/hooks/useUpdater').UpdateProgress;
  updateVerifying?: boolean;
  onOpenReleaseNotes: (trigger: HTMLElement) => void;
  onRestartAndUpdate: () => void;
}
