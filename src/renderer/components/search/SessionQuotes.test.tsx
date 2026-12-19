import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import type { HistoryWindow, SessionQuote } from '../../../shared/sessionQuotes';
import { readWindow } from './history';
import { SentQuotes } from './SessionQuotes';

vi.mock('./history', async (original) => ({
  ...await original<typeof import('./history')>(),
  readWindow: vi.fn(),
}));

const quote: SessionQuote = {
  kind: 'message', sessionId: 'source', title: 'Meeting', messageId: 'target',
  role: 'user', fingerprint: 'original', excerpt: 'Decision',
};
const page: HistoryWindow = {
  sessionId: 'source', version: 'v1',
  rows: [{
    id: 'target', role: 'user', text: 'Original text', start: 0, length: 13,
    timestamp: '', fingerprint: 'original',
  }],
  previous: { id: 'before', offset: 0 }, next: { id: 'after', offset: 0 },
};

async function preview(result: HistoryWindow) {
  vi.mocked(readWindow).mockResolvedValue(result);
  render(<SentQuotes items={[quote]} />);
  fireEvent.click(screen.getByRole('button', { name: /Meeting/ }));
  const dialog = within(screen.getByRole('dialog'));
  await dialog.findByText('Original text');
  return dialog;
}

it('omits both pagination controls when the surrounding messages are outside the quote', async () => {
  const dialog = await preview(page);
  expect(dialog.getAllByRole('button')).toHaveLength(1);
  fireEvent.click(dialog.getByRole('button'));
  expect(readWindow).toHaveBeenCalledWith({ sessionId: 'source', version: 'v1', release: true });
});

it('allows paging only toward the remaining part of a long quoted message', async () => {
  const dialog = await preview({
    ...page, rows: [{ ...page.rows[0], length: 100 }], next: { id: 'target', offset: 13 },
  });
  const buttons = dialog.getAllByRole('button');
  expect(buttons).toHaveLength(2);
  vi.mocked(readWindow).mockResolvedValueOnce({
    ...page, rows: [{ ...page.rows[0], start: 13, text: 'Remaining text', length: 27 }],
  });
  fireEvent.click(buttons[1]);
  await dialog.findByText('Remaining text');
  expect(readWindow).toHaveBeenCalledWith({
    sessionId: 'source', version: 'v1', afterCursor: { id: 'target', offset: 13 },
  });
});
