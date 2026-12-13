export interface LegacyCronRow {
  id: string;
  name: string;
  status: 'running' | 'stopped';
  /** Raw CronTask object — forwarded to LegacyCronOverlay on click. */
  raw: Record<string, unknown>;
  workspacePath: string;
  updatedAt: number;
}
