import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { ManagedBrowserControls } from './ManagedBrowserControls';
import { BrowserCheck } from '@/pages/settings/sections/BrowserCheck';
const api = vi.hoisted(() => ({ apiPost: vi.fn(), check: vi.fn() }));
vi.mock('@/context/TabContext', () => ({ useTabApi: () => api }));
vi.mock('@/api/apiFetch', () => ({ apiPostJson: api.check }));
const open = {
  sessionId: 'test',
  instance: 'page',
  page: 'open',
  revision: 2,
  active: false,
};
const props = { sessionId: 'test', unavailable: false, conflict: false };
beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
});
afterEach(() => {
  vi.resetAllMocks();
});

it('renders no action while idle or on an unrelated Session', async () => {
  api.apiPost.mockResolvedValueOnce({ ...open, sessionId: 'other' });
  const { container } = render(<ManagedBrowserControls {...props} />);
  await waitFor(() => expect(api.apiPost).toHaveBeenCalledOnce());
  expect(container).toBeEmptyDOMElement();
});
it('scopes controls to one page lifetime, withholds manual status until confirmed', async () => {
  const handoff = Promise.withResolvers<unknown>();
  api.apiPost.mockResolvedValueOnce(open).mockReturnValueOnce(handoff.promise);
  render(<ManagedBrowserControls {...props} />);
  fireEvent.click(await screen.findByRole('button', { name: '接管' }));
  expect(api.apiPost).toHaveBeenLastCalledWith(
    '/api/session/browser',
    { action: 'takeover', instance: 'page', sessionId: 'test' },
    expect.objectContaining({ signal: expect.anything() }),
  );
  expect(screen.queryByText('交回 AI')).not.toBeInTheDocument();
  handoff.resolve({ ...open, page: 'manual', revision: 3 });
  expect(await screen.findByText('交回 AI')).toBeInTheDocument();
});
it('shows a lost page and unresolved submission without stale success or focus actions', async () => {
  api.apiPost.mockResolvedValueOnce({
    ...open,
    instance: undefined,
    unknown: true,
    page: 'lost',
    lastSuccessAt: Date.now(),
  });
  render(<ManagedBrowserControls {...props} />);
  expect(await screen.findByText(/请勿重复提交/)).toBeInTheDocument();
  expect(screen.queryByText(/最近成功|定位窗口|接管/)).not.toBeInTheDocument();
});
it('does not contact the Session when a historical conflict disables the presets', () => {
  render(<ManagedBrowserControls {...props} conflict />);
  expect(screen.getByText(/同时选中了两个浏览器/)).toBeInTheDocument();
  expect(api.apiPost).not.toHaveBeenCalled();
});
it('keeps browser checks opt-in and distinguishes a configuration-only check', async () => {
  api.check.mockResolvedValueOnce({
    success: true,
    code: 'BROWSER_CONFIGURATION_ONLY',
  });
  render(<BrowserCheck serverId="playwright" />);
  expect(api.check).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('检查浏览器'));
  expect(await screen.findByText(/只核对了配置/)).toBeInTheDocument();
  expect(api.check).toHaveBeenCalledWith('/api/browser/inspect', {
    serverId: 'playwright',
  });
});

it('offers an explicit close with the page loss warning when handoff is not confirmed', async () => {
  api.apiPost.mockResolvedValueOnce({
    ...open,
    page: 'modal',
    reason: 'BROWSER_HANDOFF_BLOCKED',
  });
  render(<ManagedBrowserControls {...props} />);
  expect(await screen.findByText(/关闭会丢失当前页面/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /关闭/ })).toBeEnabled();
  expect(screen.queryByText('交回 AI')).not.toBeInTheDocument();
});
