// Orphans need the full source graph, including contracts used only as types.
import runtime from './.dependency-cruiser.cjs';

export default {
  options: { ...runtime.options, tsPreCompilationDeps: true },
  forbidden: [
    {
      name: 'no-orphans',
      severity: 'warn',
      comment:
        'Orphan modules (no other file imports them) are usually leftovers from deleted features that nobody noticed. Either delete the file or wire it back into the entry it should serve. Excludes config files, declaration files, and entry points which are legitimately not imported.',
      from: {
        orphan: true,
        pathNot: [
          '(^|/)\\.[^/]+\\.(?:js|cjs|mjs|ts|json)$', // dotfiles like .eslintrc
          '\\.d\\.ts$',
          '(^|/)tsconfig\\.json$',
          '(^|/)(babel|nodemon|jest|vitest|webpack|esbuild|vite|tailwind|postcss|stylelint)\\.config\\.(js|cjs|mjs|ts)$',
          '^src/server/index\\.ts$', // sidecar entry
          '^src/server/plugin-bridge/main\\.ts$', // bridge entry
          '^src/cli/myagents\\.ts$', // CLI entry
          '^src/renderer/main\\.tsx$', // renderer entry
          '^src-tauri/', // Rust files: depcruise sees them only via fs walk; not part of TS graph
        ]
      },
      to: {}
    },
  ]
};
