import { describe, expect, it } from 'vitest';

import { themeRegistry } from './registry';
import {
  collectContractBlocks,
  collectDeclaredTokens,
  parseThemeStylesheet,
} from './stylesheet-contract';

function channel(value: number): number {
  const normalized = value / 255;
  return normalized <= 0.04045
    ? normalized / 12.92
    : ((normalized + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const value = Number.parseInt(hex.slice(1), 16);
  return 0.2126 * channel((value >> 16) & 255)
    + 0.7152 * channel((value >> 8) & 255)
    + 0.0722 * channel(value & 255);
}

function contrast(foreground: string, background: string): number {
  const first = luminance(foreground);
  const second = luminance(background);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

function applyBrightness(hex: string, multiplier: number): string {
  const value = Number.parseInt(hex.slice(1), 16);
  return `#${[
    (value >> 16) & 255,
    (value >> 8) & 255,
    value & 255,
  ].map(channelValue => Math.min(255, Math.round(channelValue * multiplier))
    .toString(16)
    .padStart(2, '0')).join('')}`;
}

function tokensFor(stylesheetText: string, themeId: string, scheme: 'light' | 'dark'): Map<string, string> {
  const selector = `html[data-theme-id='${themeId}'][data-color-scheme='${scheme}']`;
  const allowedSelectorLists = themeId === 'myagents-default'
    ? [[`html[data-color-scheme='${scheme}']`, selector]]
    : [[selector]];
  const stylesheet = parseThemeStylesheet(stylesheetText);
  return collectDeclaredTokens(collectContractBlocks(
    stylesheet.topLevelBlocks,
    selector,
    allowedSelectorLists,
    `contrast selector ${selector}`,
  ));
}

function resolvedColorToken(tokens: Map<string, string>, tokenName: string): string {
  const value = tokens.get(tokenName)!;
  const reference = value.match(/^var\((--[a-z0-9-]+)\)$/)?.[1];
  return reference ? tokens.get(reference)! : value;
}

describe('production Theme contrast', () => {
  it('keeps media controls dark with readable foreground and activity in every scheme', () => {
    for (const definition of themeRegistry.getAcceptedDefinitions()) {
      for (const scheme of ['light', 'dark'] as const) {
        const tokens = tokensFor(definition.stylesheetText, definition.id, scheme);
        const background = tokens.get('--media-control-bg')!;
        const foreground = tokens.get('--media-control-text')!;
        const accent = tokens.get('--media-control-accent')!;
        const label = `${definition.id}.${scheme} media`;
        for (const color of [background, foreground, accent]) {
          expect(color, label).toMatch(/^#[a-f\d]{6}$/i);
        }
        expect(luminance(background), label).toBeLessThan(0.1);
        expect(contrast(foreground, background), label).toBeGreaterThanOrEqual(4.5);
        expect(contrast(accent, background), `${label} activity`).toBeGreaterThanOrEqual(3);
        const muted = `#${[1, 3, 5].map(offset => Math.round(
          Number.parseInt(foreground.slice(offset, offset + 2), 16) * 0.75
          + Number.parseInt(background.slice(offset, offset + 2), 16) * 0.25,
        ).toString(16).padStart(2, '0')).join('')}`;
        expect(contrast(muted, background), `${label} secondary text`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
  it('keeps recording stop labels white and readable in every theme and scheme', () => {
    for (const definition of themeRegistry.getAcceptedDefinitions()) {
      for (const scheme of ['light', 'dark'] as const) {
        const tokens = tokensFor(definition.stylesheetText, definition.id, scheme);
        const foreground = tokens.get('--media-stop-text')!;
        const background = tokens.get('--media-stop-bg')!;
        const surface = tokens.get('--media-control-bg')!;
        expect(foreground).toBe('#ffffff');
        expect(contrast(foreground, background)).toBeGreaterThanOrEqual(4.5);
        const hover = (color: string) => `#${[1, 3, 5].map(offset => Math.round(
          Number.parseInt(color.slice(offset, offset + 2), 16) * 0.9
          + Number.parseInt(surface.slice(offset, offset + 2), 16) * 0.1,
        ).toString(16).padStart(2, '0')).join('')}`;
        expect(contrast(hover(foreground), hover(background))).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
  it('maps user bubbles and their fade endpoints to the sidebar in every production scheme', () => {
    for (const definition of themeRegistry.getAcceptedDefinitions()) {
      for (const scheme of ['light', 'dark'] as const) {
        const tokens = tokensFor(definition.stylesheetText, definition.id, scheme);
        expect(tokens.get('--message-user-bg')).toBe('var(--global-sidebar-bg)');
        expect(tokens.get('--message-user-bg-a0')).toBe('var(--global-sidebar-bg-a0)');
      }
    }
  });
  it('keeps the global sidebar subtly deeper than page paper in every scheme', () => {
    for (const definition of themeRegistry.getAcceptedDefinitions()) {
      for (const scheme of ['light', 'dark'] as const) {
        const tokens = tokensFor(definition.stylesheetText, definition.id, scheme);
        const paper = luminance(tokens.get('--paper')!);
        const sidebar = luminance(tokens.get('--global-sidebar-bg')!);
        const inset = luminance(tokens.get('--paper-inset')!);

        expect(sidebar, `${definition.id}.${scheme} sidebar vs paper`).toBeLessThan(paper);
        expect(sidebar, `${definition.id}.${scheme} sidebar vs inset`).toBeGreaterThan(inset);
        expect(tokens.get('--global-sidebar-bg'), `${definition.id}.${scheme} sidebar identity`)
          .not.toBe(tokens.get('--paper-elevated'));
      }
    }
  });

  it('lifts the active Tab above the title bar with readable text in every theme and scheme', () => {
    for (const definition of themeRegistry.getAcceptedDefinitions()) {
      for (const scheme of ['light', 'dark'] as const) {
        const tokens = tokensFor(definition.stylesheetText, definition.id, scheme);
        const surface = resolvedColorToken(tokens, '--paper-elevated');
        const bar = resolvedColorToken(tokens, '--global-sidebar-bg');
        const label = `${definition.id}.${scheme} active tab`;
        expect(luminance(surface), label).toBeGreaterThan(luminance(bar));
        expect(contrast(resolvedColorToken(tokens, '--ink'), surface), label).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('keeps every optional light Theme toggle thumb on the light control surface', () => {
    const lightSurfaceFloor = luminance('#f0f0f0');

    for (const definition of themeRegistry.getAcceptedDefinitions().filter(
      candidate => candidate.id !== 'myagents-default',
    )) {
      const tokens = tokensFor(definition.stylesheetText, definition.id, 'light');
      expect(
        luminance(tokens.get('--toggle-thumb')!),
        `${definition.id}.light toggle thumb`,
      ).toBeGreaterThanOrEqual(lightSurfaceFloor);
    }
  });

  it('keeps every optional light Theme primary action foreground on the light control surface', () => {
    const lightSurfaceFloor = luminance('#f0f0f0');

    for (const definition of themeRegistry.getAcceptedDefinitions().filter(
      candidate => candidate.id !== 'myagents-default',
    )) {
      const tokens = tokensFor(definition.stylesheetText, definition.id, 'light');
      expect(
        luminance(resolvedColorToken(tokens, '--button-primary-text')),
        `${definition.id}.light primary action foreground`,
      ).toBeGreaterThanOrEqual(lightSurfaceFloor);
    }
  });

  it('keeps every optional light Theme solid Accent foreground on the light control surface', () => {
    const lightSurfaceFloor = luminance('#f0f0f0');

    for (const definition of themeRegistry.getAcceptedDefinitions().filter(
      candidate => candidate.id !== 'myagents-default',
    )) {
      const tokens = tokensFor(definition.stylesheetText, definition.id, 'light');
      expect(
        luminance(tokens.get('--on-accent')!),
        `${definition.id}.light solid Accent foreground`,
      ).toBeGreaterThanOrEqual(lightSurfaceFloor);
    }
  });

  it('keeps every dark Theme primary action readable with the intended foreground polarity', () => {
    const lightSurfaceFloor = luminance('#f0f0f0');

    for (const definition of themeRegistry.getAcceptedDefinitions()) {
      const tokens = tokensFor(definition.stylesheetText, definition.id, 'dark');
      const foreground = resolvedColorToken(tokens, '--button-primary-text');

      expect(
        contrast(foreground, tokens.get('--button-primary-bg')!),
        `${definition.id}.dark primary action`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrast(foreground, tokens.get('--button-primary-bg-hover')!),
        `${definition.id}.dark primary action hover`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        luminance(foreground),
        `${definition.id}.dark primary action foreground polarity`,
      ).toBeGreaterThanOrEqual(lightSurfaceFloor);
    }
  });

  it('keeps reviewed dark Theme toggle thumb polarity stable', () => {
    for (const definition of themeRegistry.getAcceptedDefinitions()) {
      const tokens = tokensFor(definition.stylesheetText, definition.id, 'dark');
      const thumb = tokens.get('--toggle-thumb')!;
      expect(
        luminance(thumb),
        `${definition.id}.dark toggle thumb polarity`,
      ).toBeGreaterThanOrEqual(0.5);
    }
  });

  it('keeps every palette Theme core text and solid action state at 4.5:1 or better', () => {
    const solidActionPairs = [
      ['accent action', '--on-accent', '--accent'],
      ['accent action hover', '--on-accent', '--accent-warm-hover'],
      ['primary action', '--button-primary-text', '--button-primary-bg'],
      ['primary action hover', '--button-primary-text', '--button-primary-bg-hover'],
      ['fixed dark action', '--button-dark-text', '--button-dark-bg'],
      ['fixed dark action hover', '--button-dark-text', '--button-dark-bg-hover'],
      ['secondary action', '--button-secondary-text', '--button-secondary-bg'],
      ['secondary action hover', '--button-secondary-text', '--button-secondary-bg-hover'],
      ['success action', '--on-success', '--success'],
      ['error action', '--on-error', '--error'],
      ['error action hover', '--on-error', '--error-hover'],
      ['warning action', '--on-warning', '--warning'],
      ['info action', '--on-info', '--info'],
    ] as const;

    for (const definition of themeRegistry.getAcceptedDefinitions().filter(
      candidate => candidate.id !== 'myagents-default' && candidate.id !== 'default-black',
    )) {
      for (const scheme of ['light', 'dark'] as const) {
        const tokens = tokensFor(definition.stylesheetText, definition.id, scheme);
        const ink = tokens.get('--ink')!;
        const paper = tokens.get('--paper')!;

        expect(contrast(ink, paper), `${definition.id}.${scheme} body`).toBeGreaterThanOrEqual(4.5);
        for (const [label, foregroundToken, backgroundToken] of solidActionPairs) {
          expect(
            contrast(tokens.get(foregroundToken)!, tokens.get(backgroundToken)!),
            `${definition.id}.${scheme} ${label}`,
          ).toBeGreaterThanOrEqual(4.5);
        }

        // Several existing semantic buttons use `hover:brightness-110` on the
        // whole painted control. Test the rendered pair, not only its base
        // Tokens, because white foregrounds clip while the surface brightens.
        for (const status of ['success', 'error', 'warning', 'info'] as const) {
          expect(
            contrast(
              applyBrightness(tokens.get(`--on-${status}`)!, 1.1),
              applyBrightness(tokens.get(`--${status}`)!, 1.1),
            ),
            `${definition.id}.${scheme} ${status} brightness hover`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it('keeps every code surface integrated with its scheme and every Prism color readable', () => {
    for (const definition of themeRegistry.getAcceptedDefinitions()) {
      for (const scheme of ['light', 'dark'] as const) {
        const tokens = tokensFor(definition.stylesheetText, definition.id, scheme);
        const paper = tokens.get('--paper')!;
        const inset = tokens.get('--paper-inset')!;
        const codeBackground = tokens.get('--code-bg')!;
        const codeHeader = tokens.get('--code-header-bg')!;
        const codeText = tokens.get('--code-text')!;
        const codeLineNumber = tokens.get('--code-line-number')!;
        const paperLuminance = luminance(paper);
        const insetLuminance = luminance(inset);
        const codeLuminance = luminance(codeBackground);
        const headerLuminance = luminance(codeHeader);

        expect(
          contrast(codeText, codeBackground),
          `${definition.id}.${scheme} code text`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrast(codeLineNumber, codeBackground),
          `${definition.id}.${scheme} code line number`,
        ).toBeGreaterThanOrEqual(3);

        if (scheme === 'light') {
          expect(codeLuminance, `${definition.id}.light code vs paper`)
            .toBeLessThan(paperLuminance);
          expect(codeLuminance, `${definition.id}.light code vs inset`)
            .toBeGreaterThan(insetLuminance);
          expect(headerLuminance, `${definition.id}.light code header`)
            .toBeLessThan(codeLuminance);
        } else {
          expect(codeLuminance, `${definition.id}.dark code vs paper`)
            .toBeLessThan(paperLuminance);
          expect(codeLuminance, `${definition.id}.dark code vs inset`)
            .toBeGreaterThanOrEqual(insetLuminance);
          expect(headerLuminance, `${definition.id}.dark code header`)
            .toBeGreaterThan(codeLuminance);
        }

        for (const [selector, style] of Object.entries(definition.schemes[scheme].prism)) {
          if (!style.color?.startsWith('#')) continue;
          expect(
            contrast(style.color, codeBackground),
            `${definition.id}.${scheme} Prism ${selector}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it.each(['myagents-light', 'default-black'])('keeps %s light primary action readable', (themeId) => {
    const definition = themeRegistry.getAcceptedDefinitions().find(
      candidate => candidate.id === themeId,
    )!;
    const tokens = tokensFor(definition.stylesheetText, definition.id, 'light');
    const foreground = resolvedColorToken(tokens, '--button-primary-text');

    expect(contrast(foreground, tokens.get('--button-primary-bg')!)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(foreground, tokens.get('--button-primary-bg-hover')!)).toBeGreaterThanOrEqual(4.5);
  });
});
