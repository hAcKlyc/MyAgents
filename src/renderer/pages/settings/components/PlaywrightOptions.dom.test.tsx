import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { PlaywrightOptions } from './PlaywrightOptions';

describe('Playwright settings use the pinned device and channel list', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en-US');
  });

  it('shows the stale selection and offers supported replacements without mutating the setting', () => {
    const onChange = vi.fn();
    render(
      <PlaywrightOptions
        browser=""
        device="Galaxy S23"
        error="PLAYWRIGHT_INVALID_DEVICE"
        onChange={onChange}
      />,
    );
    expect(screen.getByText('Default (Chrome)')).toBeInTheDocument();
    expect(screen.getByText('Galaxy S23')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Choose another device');
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Device emulation' }));
    fireEvent.click(screen.getByRole('button', { name: 'Galaxy S24' }));
    expect(onChange).toHaveBeenCalledWith({ device: 'Galaxy S24' });
  });

  it('lists the actual nondefault Chromium channel and localizes headless errors', async () => {
    await i18n.changeLanguage('zh-CN');
    const onChange = vi.fn();
    render(
      <PlaywrightOptions
        browser="obsolete"
        device=""
        error="PLAYWRIGHT_INVALID_HEADLESS"
        onChange={onChange}
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('无头参数不接受值');
    fireEvent.click(screen.getByRole('button', { name: '浏览器' }));
    fireEvent.click(screen.getByRole('button', { name: 'Chromium' }));
    expect(onChange).toHaveBeenCalledWith({ browser: 'chromium' });
  });
});
