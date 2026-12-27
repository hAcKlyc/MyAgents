import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { OverlayOwnerActiveContext } from '@/context/OverlayOwnerActiveContext';
import type { Project } from '@/config/types';
import WorkspaceSelector from './launcher/WorkspaceSelector';
import RuntimeSelector from './RuntimeSelector';

const projects: Project[] = ['First', 'Second'].map(name => ({
  id: name, name, path: `/projects/${name}`, providerId: null, permissionMode: null,
}));
const detections = {
  builtin: { installed: true }, dsh: { installed: true }, antigravity: { installed: false },
  'claude-code': { installed: false }, codex: { installed: false },
};

describe.each(['workspace', 'runtime'])('General settings %s selector', (kind) => {
  async function open(restoreTriggerFocus = true) {
    const user = userEvent.setup();
    const select = vi.fn();
    const selector = kind === 'workspace'
      ? <WorkspaceSelector variant="panel" restoreTriggerFocus={restoreTriggerFocus} projects={projects} selectedProject={projects[0]}
          defaultWorkspacePath={projects[0].path} onSelect={select} />
      : <RuntimeSelector variant="panel" restoreTriggerFocus={restoreTriggerFocus} integratedOnly detections={detections}
          value="builtin" onChange={select} />;
    const view = (active: boolean) => (
      <OverlayOwnerActiveContext.Provider value={active}>
        {selector}
        <input aria-label="Other setting" />
      </OverlayOwnerActiveContext.Provider>
    );
    const { rerender } = render(view(true));
    const trigger = screen.getByRole('button', { expanded: false });
    // Accessibility activation in WebKit can click a button without focusing it.
    fireEvent.click(trigger);
    if (restoreTriggerFocus) expect(trigger).toHaveFocus();
    const option = screen.getByRole('button', { pressed: false });
    await waitFor(() => expect(option).toBeVisible());
    if (kind === 'workspace') expect(screen.getByText('Agent 工作区')).toBeVisible();
    option.focus();
    expect(option).toHaveFocus();
    return { user, trigger, option, select, hideTab: () => rerender(view(false)) };
  }

  it('restores focus on Escape without changing the selection', async () => {
    const { user, trigger, option, select } = await open();
    fireEvent.keyDown(option, { key: 'Escape', isComposing: true });
    expect(option).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(select).not.toHaveBeenCalled();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
  });

  it('restores focus after committing a keyboard selection', async () => {
    const { user, trigger, select } = await open();
    await user.keyboard('{Enter}');
    expect(select).toHaveBeenCalledExactlyOnceWith(kind === 'workspace' ? projects[1] : 'dsh');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
  });

  it('keeps focus management with other callers unless they opt in', async () => {
    const { trigger, user } = await open(false);
    await user.keyboard('{Enter}');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).not.toHaveFocus();
  });

  it('leaves focus alone on outside dismissal or when its tab is hidden', async () => {
    const { trigger, hideTab } = await open();
    const outside = screen.getByRole('textbox');
    const focus = vi.spyOn(trigger, 'focus');
    fireEvent.mouseDown(outside);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(focus).not.toHaveBeenCalled();
    fireEvent.click(trigger);
    outside.focus();
    hideTab();
    expect(screen.queryByRole('button', { pressed: false })).toBeNull();
    expect(outside).toHaveFocus();
  });
});
