import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { PermissionModeIcon } from './PermissionModeMenu';

describe('PermissionModeIcon', () => {
  it.each(['acceptEdits', 'accept-edits', 'auto-edit'])(
    'renders ShieldQuestionIcon for %s because gated actions still require user confirmation',
    (mode) => {
      const { container } = render(<PermissionModeIcon value={mode} className="h-4 w-4" />);
      expect(container.querySelector('.app-icon-shield-question')).toBeInTheDocument();
      expect(container.querySelector('.app-icon-file-edit')).not.toBeInTheDocument();
    },
  );
});
