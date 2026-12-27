// @vitest-environment jsdom
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import WorkspaceIcon from '@/components/launcher/WorkspaceIcon';
import WorkspaceIconGrid from '@/components/launcher/WorkspaceIconGrid';
import { getSystemPresetProjectMetadata, PRESET_TEMPLATES } from '../../../shared/config-types';

import {
  ALL_WORKSPACE_ICON_IDS,
  DEFAULT_WORKSPACE_ICON,
  LEGACY_WORKSPACE_ICON_IDS,
  WORKSPACE_ICONS,
  resolveWorkspaceIconId,
} from './index';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

// Every ID the previous Phosphor set could have written into a saved config.
const PREVIOUS_IDS = [
  'robot', 'brain', 'sparkle', 'lightning', 'atom', 'cpu', 'detective',
  'cat', 'dog', 'bird', 'butterfly', 'fish', 'paw-print', 'bug', 'bug-beetle',
  'sun', 'moon-stars', 'star', 'planet', 'globe', 'cloud', 'rainbow', 'meteor',
  'lightbulb', 'rocket', 'compass', 'palette', 'music-note', 'guitar', 'camera', 'headphones',
  'flower-lotus', 'leaf', 'plant', 'tree', 'mountains', 'fire', 'umbrella',
  'heart', 'crown', 'diamond', 'trophy', 'gift', 'balloon', 'ghost', 'alien', 'game-controller', 'puzzle-piece',
  'folder-open', 'cube',
];

describe('workspace identity icons', () => {
  it('resolves every previously stored icon ID to a current image', () => {
    for (const id of PREVIOUS_IDS) {
      const resolved = resolveWorkspaceIconId(id);
      expect(resolved, id).toBeDefined();
      expect(WORKSPACE_ICONS).toHaveProperty(resolved!);
    }
    for (const target of Object.values(LEGACY_WORKSPACE_ICON_IDS)) {
      expect(ALL_WORKSPACE_ICON_IDS).toContain(target);
    }
  });

  it('shows the neutral project folder for unset and old default icons, and Mino keeps lightning', () => {
    expect(DEFAULT_WORKSPACE_ICON).toBe('project');
    expect(ALL_WORKSPACE_ICON_IDS[0]).toBe('project');
    for (const unset of [undefined, null, '', 'project', 'cube', 'folder-open']) {
      expect(resolveWorkspaceIconId(unset), String(unset)).toBe('project');
    }
    // Robot stays a selectable identity, no longer the fallback.
    expect(resolveWorkspaceIconId('robot')).toBe('robot');
    expect(resolveWorkspaceIconId(getSystemPresetProjectMetadata('mino').icon)).toBe('lightning');
    expect(resolveWorkspaceIconId(PRESET_TEMPLATES.find(t => t.name === 'Mino')?.icon)).toBe('lightning');
    expect(resolveWorkspaceIconId(PRESET_TEMPLATES.find(t => t.name === 'Timo')?.icon)).toBe('compass');
  });

  it('renders the bundled folder when no icon was saved', () => {
    const { container } = render(<WorkspaceIcon size={16} />);
    const img = container.querySelector('img');
    expect(img).toHaveAttribute('data-workspace-icon', 'project');
    expect(img).toHaveAttribute('src', WORKSPACE_ICONS.project);
  });

  it('leaves emoji icons to the text fallback', () => {
    expect(resolveWorkspaceIconId('🚀')).toBeUndefined();
    const { container } = render(<WorkspaceIcon icon="🚀" size={16} />);
    expect(container.querySelector('img')).toBeNull();
    expect(container).toHaveTextContent('🚀');
  });

  it.each(['constructor', '__proto__', 'toString', 'future-icon'])('does not resolve unsupported ID %s via inherited properties', id => {
    expect(resolveWorkspaceIconId(id)).toBeUndefined();
  });

  it('renders a legacy ID as the same image as its mapped ID', () => {
    const { container } = render(<WorkspaceIcon icon="moon-stars" size={20} />);
    const img = container.querySelector('img');
    expect(img).toHaveAttribute('data-workspace-icon', 'moon');
    expect(img).toHaveAttribute('src', WORKSPACE_ICONS.moon);
    expect(img).toHaveAttribute('width', '20');
  });

  it('renders every bundled image at the requested size', () => {
    expect(ALL_WORKSPACE_ICON_IDS).toHaveLength(62);
    const images = resolve(import.meta.dirname, 'images');
    expect(readdirSync(images).sort()).toEqual(ALL_WORKSPACE_ICON_IDS.map(id => `${id}.png`).sort());
    for (const [id, src] of Object.entries(WORKSPACE_ICONS)) {
      expect(resolveWorkspaceIconId(id)).toBe(id);
      expect(src).toMatch(new RegExp(`/${id}\\.png$`));
      const { container, unmount } = render(<WorkspaceIcon icon={id} size={16} className="test-icon" />);
      const img = container.querySelector('img');
      expect(img).toHaveAttribute('src', src);
      expect(img).toHaveAttribute('width', '16');
      expect(img).toHaveAttribute('height', '16');
      expect(img).toHaveAttribute('alt', '');
      expect(img).toHaveClass('test-icon', 'shrink-0');
      const png = readFileSync(resolve(images, `${id}.png`));
      expect(png.readUInt32BE(16)).toBe(128);
      expect(png.readUInt32BE(20)).toBe(128);
      expect(png[25]).toBe(6); // PNG truecolour with alpha.
      unmount();
    }
  });

  it('selects portraits through the same grid and keeps the default first', () => {
    const onSelect = vi.fn();
    const { container, rerender } = render(<WorkspaceIconGrid value={undefined} onSelect={onSelect} />);
    const buttons = container.querySelectorAll('button');
    expect(buttons).toHaveLength(ALL_WORKSPACE_ICON_IDS.length);
    expect(buttons[0].querySelector('[data-workspace-icon]')).toHaveAttribute('data-workspace-icon', DEFAULT_WORKSPACE_ICON);
    const portraitButton = container.querySelector('button[title="companion-star"]')!;
    fireEvent.click(portraitButton);
    expect(onSelect).toHaveBeenLastCalledWith('companion-star');
    rerender(<WorkspaceIconGrid value="companion-star" onSelect={onSelect} />);
    expect(portraitButton).toHaveAttribute('aria-pressed', 'true');
    rerender(<WorkspaceIconGrid value="meteor" onSelect={onSelect} />);
    expect(container.querySelector('button[title="rocket"]')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(buttons[0]);
    expect(onSelect).toHaveBeenLastCalledWith('');
  });
});
