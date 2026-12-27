import { describe, expect, it } from 'vitest';
import {
  defaultPlaywrightBrowser,
  playwrightBrowsers,
  playwrightDevices,
  validatePlaywrightOptions,
} from './playwrightOptions';

describe('standard Playwright arguments', () => {
  it('preserves upstream defaults and accepts both supported spellings', () => {
    expect(defaultPlaywrightBrowser).toBe('chrome');
    expect(playwrightBrowsers).toEqual(
      expect.arrayContaining(['chrome', 'msedge', 'chromium', 'firefox', 'webkit']),
    );
    expect(playwrightDevices).toContain('Galaxy S24');
    expect(validatePlaywrightOptions([])).toBeUndefined();
    const args = [
      '--browser=chrome',
      '--device',
      'Galaxy S24',
      '--headless',
      '--isolated',
      '--viewport-size=500x600',
    ];
    expect(validatePlaywrightOptions(Object.freeze(args))).toBeUndefined();
    expect(validatePlaywrightOptions(['--browser', 'firefox', '--device=Desktop Firefox'])).toBeUndefined();
  });
  it.each([
    [['--device=Galaxy S23'], 'PLAYWRIGHT_INVALID_DEVICE'],
    [['--device'], 'PLAYWRIGHT_INVALID_DEVICE'],
    [['--browser=unknown'], 'PLAYWRIGHT_INVALID_BROWSER'],
    [['--headless=false'], 'PLAYWRIGHT_INVALID_HEADLESS'],
    [['--headless', 'true'], 'PLAYWRIGHT_INVALID_HEADLESS'],
    [['--device=iPhone 15', '--browser=firefox'], 'PLAYWRIGHT_DEVICE_CONFLICT'],
    [['--cdp-endpoint=http://localhost', '--device=Desktop Chrome'], 'PLAYWRIGHT_DEVICE_CONFLICT'],
  ] as const)('diagnoses unsupported options %j', (args, code) => {
    expect(validatePlaywrightOptions(args)).toBe(code);
  });
});
