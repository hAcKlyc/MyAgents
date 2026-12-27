import options from './playwright-options.json';

export const playwrightDevices = Object.keys(options.mobile);
export const playwrightBrowsers = options.browsers;
export const defaultPlaywrightBrowser = options.defaultChannel;

export type PlaywrightOptionError =
  | 'PLAYWRIGHT_INVALID_DEVICE'
  | 'PLAYWRIGHT_INVALID_BROWSER'
  | 'PLAYWRIGHT_INVALID_HEADLESS'
  | 'PLAYWRIGHT_DEVICE_CONFLICT';

/** Validate only known product options. Preserve original argv and leave custom MCPs alone. */
export function validatePlaywrightOptions(args: readonly string[]): PlaywrightOptionError | undefined {
  let browser: string | undefined;
  let device: string | undefined;
  let external = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') break;
    const key = arg.split('=', 1)[0];
    if (key === '--headless') {
      if (arg !== key || /^(true|false|0|1)$/i.test(args[i + 1] ?? '')) return 'PLAYWRIGHT_INVALID_HEADLESS';
    } else if (key === '--device' || key === '--browser') {
      const value = key === arg ? args[++i] : arg.slice(key.length + 1);
      if (key === '--device') {
        if (!playwrightDevices.includes(value)) return 'PLAYWRIGHT_INVALID_DEVICE';
        device = value;
      } else {
        if (!playwrightBrowsers.includes(value)) return 'PLAYWRIGHT_INVALID_BROWSER';
        browser = value;
      }
    } else if (key === '--cdp-endpoint') external = true;
  }
  if (
    device &&
    (external || (browser === 'firefox' && options.mobile[device as keyof typeof options.mobile]))
  ) {
    return 'PLAYWRIGHT_DEVICE_CONFLICT';
  }
}
