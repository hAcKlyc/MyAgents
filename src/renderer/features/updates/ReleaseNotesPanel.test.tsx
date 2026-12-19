import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import type { AppUpdater } from '@/hooks/useUpdater';
import { dismissTopmost } from '@/utils/closeLayer';
import CustomTitleBar from '@/components/CustomTitleBar';
import ReleaseNotesPanel from './ReleaseNotesPanel';
import { ReleaseBody } from './ReleaseBody';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(), open: vi.fn(), read: vi.fn<() => number | null>(),
  releases: [
    { version: '0.6.2', date: '2026-12-13', bodyMarkdown: '### Added\n\n- **新功能。** 操作说明\n  - 子项' },
    { version: '0.6.1', date: '2026-12-12', bodyMarkdown: '### Unknown\n\n- 旧版内容' },
  ],
}));
vi.mock('virtual:release-history', () => ({ default: mocks.releases }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@/api/tauriClient', () => ({ isTauri: () => false }));
vi.mock('@/utils/openExternal', () => ({ openExternal: mocks.open }));
vi.mock('@/analytics', () => ({ track: vi.fn() }));

const trigger = document.createElement('button');
const props = {
  currentVersion: '0.6.1', onRestart: vi.fn(async () => {}), onClose: vi.fn(), trigger, confirming: false,
};
const updater: AppUpdater = {
  progress: { read: mocks.read, subscribe: () => () => {} },
  updateReady: false, downloading: false, verifying: false, preparing: false, installing: false,
  checking: false, supported: true, updateVersion: null, failedVersion: null, pendingUpdateOnStartup: null,
  availability: { kind: 'available', version: '0.6.2' },
  checkForUpdate: vi.fn(async () => 'downloading' as const), inspectUpdate: vi.fn(async () => {}),
  restartAndUpdate: vi.fn(async () => 'ok' as const), dismissPendingUpdate: vi.fn(),
};
const panel = (overrides: Partial<AppUpdater> = {}) => <ReleaseNotesPanel {...props} updater={{ ...updater, ...overrides }} />;
const catalog = (rows = mocks.releases) => JSON.stringify({ schemaVersion: 1, releases: rows });
const row = (name: RegExp) => screen.getByRole('button', { name });

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
  mocks.invoke.mockResolvedValue(catalog());
  mocks.read.mockReturnValue(null);
  document.body.appendChild(trigger);
});
afterEach(() => { trigger.remove(); vi.clearAllMocks(); });

it('renders malformed and valid links safely without URL.canParse on older WebKit', () => {
  class OldURL extends URL {}
  Object.defineProperty(OldURL, 'canParse', { value: undefined });
  vi.stubGlobal('URL', OldURL);
  try {
    const markdown = '### Notes\n\n- [valid](https://example.org/) [bad](https://[) [private](https://user@example.org/)';
    render(<ReleaseBody markdown={markdown} onLink={mocks.open} />);
    expect(screen.getAllByRole('link')).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'valid' })).toBeInTheDocument();
    expect(screen.getByText(/bad/)).toBeInTheDocument();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('uses independent titlebar actions and withdraws both during replacement', () => {
  const open = vi.fn();
  const restart = vi.fn();
  const bar = (preparing = false) => <CustomTitleBar updateReady updateVersion="0.6.2" updatePreparing={preparing}
    onOpenReleaseNotes={open} onRestartAndUpdate={restart}>Tabs</CustomTitleBar>;
  const view = render(bar());
  const question = row(/查看更新记录/);
  fireEvent.click(question);
  expect(open).toHaveBeenCalledWith(question);
  expect(restart).not.toHaveBeenCalled();
  fireEvent.click(row(/重启更新/));
  expect(restart).toHaveBeenCalledTimes(1);
  view.rerender(bar(true));
  expect(screen.queryByRole('button', { name: /更新/ })).toBeNull();
});

it('browses old notes without changing the target, transfers focus to Later and waits for readiness', async () => {
  const view = render(panel());
  await act(async () => {});
  expect(row(/^关闭$/)).toHaveFocus();
  expect(updater.inspectUpdate).toHaveBeenCalledTimes(1);
  expect(updater.checkForUpdate).not.toHaveBeenCalled();
  expect(screen.getByText('子项')).toBeVisible();
  fireEvent.keyDown(row(/v0.6.2.*新版/), { key: 'End' });
  expect(screen.getByText('旧版内容')).toBeVisible();
  expect(row(/v0.6.1/)).toHaveFocus();
  const download = row(/下载更新 v0.6.2/);
  download.focus();
  fireEvent.click(download);
  expect(updater.checkForUpdate).toHaveBeenCalledTimes(1);
  expect(row(/稍后/)).toHaveFocus();
  const transfer = { updateVersion: '0.6.2', preparing: true, downloading: true };
  view.rerender(panel(transfer));
  expect(screen.getByRole('progressbar')).not.toHaveAttribute('aria-valuenow');
  mocks.read.mockReturnValue(43);
  view.rerender(panel(transfer));
  expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '43');
  view.rerender(panel({ ...transfer, verifying: true }));
  expect(row(/正在准备更新/)).toBeDisabled();
  view.rerender(panel({ updateVersion: '0.6.2', updateReady: true }));
  expect(props.onRestart).not.toHaveBeenCalled();
  expect(screen.getByText('旧版内容')).toBeVisible();
  fireEvent.click(row(/重启更新至 v0.6.2/));
  expect(props.onRestart).toHaveBeenCalledTimes(1);
  fireEvent.mouseUp(document.querySelector('[data-overlay-backdrop]')!);
  expect(props.onClose).not.toHaveBeenCalled();
  expect(dismissTopmost()).toBe(true);
  expect(props.onClose).toHaveBeenCalledTimes(1);
  view.unmount();
  expect(trigger).toHaveFocus();
});

it('can read offline and retry only the notes, with no actions or platform probe on Linux', async () => {
  mocks.invoke.mockRejectedValueOnce(new Error('offline'));
  const view = render(panel({ supported: false }));
  await screen.findByText(/暂时无法刷新/);
  expect(screen.getByText('新功能')).toBeVisible();
  expect(updater.inspectUpdate).not.toHaveBeenCalled();
  expect(screen.queryByRole('contentinfo')).toBeNull();
  fireEvent.click(row(/^重试$/));
  await waitFor(() => expect(screen.queryByText(/暂时无法刷新/)).toBeNull());
  expect(mocks.invoke.mock.calls.map(([name]) => name)).toEqual(['fetch_release_history', 'fetch_release_history']);
  fireEvent.click(row(/GitHub/));
  expect(mocks.open).toHaveBeenCalledWith('https://github.com/hAcKlyc/MyAgents/releases', expect.any(Object));
  view.rerender(panel({ availability: { kind: 'error' } }));
  fireEvent.click(row(/^检查更新$/));
  expect(updater.checkForUpdate).not.toHaveBeenCalled();
  view.rerender(panel({ availability: { kind: 'current' } }));
  expect(document.querySelector('.rn-foot')).toBeNull();
  expect(screen.getByText(/此平台暂未提供/)).toBeVisible();
  expect(screen.getByText('当前版本 v0.6.1')).toBeVisible();
});

it('does not substitute older text under an unavailable target, or install while it is being replaced', async () => {
  const view = render(panel({ updateReady: true, updateVersion: '0.6.3' }));
  await screen.findByText(/暂时无法获取 v0.6.3/);
  expect(screen.queryByText('新功能')).toBeNull();
  fireEvent.click(row(/v0.6.1/));
  view.rerender(panel({ downloading: true, preparing: true, updateVersion: '0.6.4' }));
  expect(screen.getByText('旧版内容')).toBeVisible();
  expect(screen.getByText(/更新目标已变为 v0.6.4/)).toBeVisible();
  expect(screen.queryByRole('button', { name: /重启更新/ })).toBeNull();
  view.rerender(panel({ failedVersion: '0.6.4', updateReady: true, updateVersion: '0.6.3' }));
  expect(screen.getByText(/v0.6.4 下载失败/)).toBeVisible();
  expect(row(/重启更新至 v0.6.3/)).toBeEnabled();
});

it('keeps the reader anchored and restores restart focus when confirmation is cancelled', async () => {
  const ready = { ...updater, updateReady: true, updateVersion: '0.6.2' };
  const view = render(panel(ready));
  await act(async () => {});
  const primary = row(/重启更新至/);
  primary.focus();
  fireEvent.click(primary);
  view.rerender(<ReleaseNotesPanel {...props} updater={ready} confirming />);
  primary.blur();
  view.rerender(panel(ready));
  expect(primary).toHaveFocus();
  const scroll = document.querySelector<HTMLElement>('.rn-scroll')!;
  const article = scroll.querySelector<HTMLElement>('.rn-copy')!;
  Object.defineProperty(article.firstElementChild!, 'offsetHeight', { get: () => article.querySelector('.rn-alert') ? 38 : 0 });
  scroll.scrollTop = 200;
  fireEvent.scroll(scroll);
  view.rerender(panel({ downloading: true, updateVersion: '0.6.3' }));
  expect(scroll.scrollTop).toBe(238);
  expect(screen.getByText('新功能')).toBeVisible();
  document.body.focus();
  fireEvent.keyDown(document.body, { key: 'Tab' });
  expect(row(/^关闭$/)).toHaveFocus();
  fireEvent.keyDown(document.body, { key: 'Escape', isComposing: true });
  expect(props.onClose).not.toHaveBeenCalled();
  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(props.onClose).toHaveBeenCalledTimes(1);
});

it('does not focus a replacement installer after an earlier restart confirmation closes', async () => {
  const old = { ...updater, updateVersion: '0.6.2', updateReady: true };
  const transfer = { ...updater, updateVersion: '0.6.3', preparing: true, downloading: true };
  const replacement = { ...old, updateVersion: '0.6.3' };
  const view = render(panel(old));
  await act(async () => {});
  const primary = row(/重启更新至 v0.6.2/);
  primary.focus();
  fireEvent.click(primary);
  for (const status of [old, transfer, replacement]) {
    view.rerender(<ReleaseNotesPanel {...props} updater={status} confirming />);
  }
  view.rerender(panel(replacement));
  expect(row(/稍后/)).toHaveFocus();
  expect(row(/重启更新至 v0.6.3/)).not.toHaveFocus();
  expect(props.onRestart).toHaveBeenCalledTimes(1);
});

it('discards a closed request, preserves selection on refresh and renders only safe, explicit links', async () => {
  let deliver!: (value: string) => void;
  mocks.invoke.mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }));
  const closed = render(panel());
  closed.unmount();
  const bodyMarkdown = '### Fixed\n\n- [本地](file:///etc/passwd) [工具](javascript:alert) [网站](https://example.org/) ![图片](https://example.org/i) <script>alert(1)</script> `x`';
  mocks.invoke.mockResolvedValueOnce(catalog([{ ...mocks.releases[0], bodyMarkdown }, mocks.releases[1]]));
  render(panel());
  fireEvent.click(row(/v0.6.1/));
  await act(async () => deliver(catalog([{ ...mocks.releases[0], version: '9.9.9' }, ...mocks.releases])));
  expect(screen.queryByText(/9.9.9/)).toBeNull();
  expect(screen.getByText('旧版内容')).toBeVisible();
  fireEvent.click(row(/v0.6.2.*新版/));
  const notes = screen.getByRole('dialog');
  expect(within(notes).getAllByRole('link')).toHaveLength(1);
  expect(notes.querySelector('img, script, iframe')).toBeNull();
  expect(mocks.open).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('link', { name: '网站' }));
  expect(mocks.open).toHaveBeenCalledWith('https://example.org/', expect.any(Object));
});
