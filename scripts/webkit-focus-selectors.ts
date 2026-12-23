import type { Plugin } from 'postcss';

// WebKit can invalidate the whole page on focus changes when :focus-within
// has no local class constraint. Limit this to the generated selectors we
// measured. Preserve specificity, declarations, layer and source order.
export const webkitFocusSelectors: Plugin = {
  postcssPlugin: 'myagents-webkit-focus-selectors',
  Once(root) {
    root.walkRules(/:focus-within/, rule => {
      // Monaco emits this in both its main stylesheet and its hover module.
      // The outer .locked makes the inner test equivalent; :where keeps
      // the extra class from changing the cascade.
      if (rule.selector === '.workbench-hover-container:not(:focus-within).locked .workbench-hover-pointer:after') {
        rule.selector = rule.selector.replace(
          '.workbench-hover-container:not(:focus-within).locked ',
          '.workbench-hover-container:where(.locked):not(.locked:focus-within) ',
        );
      } else if (rule.selector.includes('group-focus-within')) {
        // Tailwind's named and unnamed group utilities. Transfer :where
        // from the group to the utility class, leaving both at (0,2,0).
        rule.selectors = rule.selectors.map(selector => selector.replace(
          /^(\.[\w\\:/-]*group-focus-within[\w\\:/-]+):is\(:where\((\.group(?:\\\/[\w-]+)?)\):focus-within \*\)$/,
          '$2:focus-within :where($1)',
        ));
      }
    });
  },
};
