import { readFileSync, writeFileSync } from 'node:fs';

const defaultHeartbeat = `---
description: >
  心跳清单 — Agent 按心跳间隔定时苏醒时会读取本文件的正文部分作为指令执行。
  正文为空时心跳会直接跳过，不请求 AI（节省 token）。
  你可以在正文中写入需要 Agent 定期检查的任务、监控项或提醒事项。
---
`;

export function readHeartbeatChecklist(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('[im/heartbeat] Cannot read HEARTBEAT.md:', error);
      return '';
    }
  }
  try {
    writeFileSync(path, defaultHeartbeat, { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      console.warn('[im/heartbeat] Cannot create HEARTBEAT.md:', error);
    }
  }
  // Keep processing pending events even without checklist instructions.
  return '';
}
