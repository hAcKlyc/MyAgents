import postcss from 'postcss';
import { describe, expect, it } from 'vitest';
import { webkitFocusSelectors } from '../../scripts/webkit-focus-selectors';

const transform = (css: string) => postcss([webkitFocusSelectors]).process(css, { from: undefined }).css;

describe('WebKit focus selectors', () => {
  it('retains the named group, breakpoint, declarations and selector ordering', () => {
    const plain = String.raw`.group-focus-within\:opacity-100`;
    const named = String.raw`.sm\:group-focus-within\/session\:opacity-100`;
    const session = String.raw`.group\/session`;
    const css = `@media (min-width: 40rem){${plain}:is(:where(.group):focus-within *),${named}:is(:where(${session}):focus-within *){opacity:1}}`;
    expect(transform(css)).toBe(`@media (min-width: 40rem){.group:focus-within :where(${plain}),${session}:focus-within :where(${named}){opacity:1}}`);
  });

  it('keeps the Monaco lock requirement without changing focused or unrelated rules', () => {
    const pointer = ' .workbench-hover-pointer:after{width:4px}';
    const other = '.workbench-hover-container:focus-within.locked .monaco-hover{outline:0}.x:not(:focus-within) .y{color:red}';
    const css = '.workbench-hover-container:not(:focus-within).locked' + pointer + other;
    const expected = '.workbench-hover-container:where(.locked):not(.locked:focus-within)' + pointer + other;
    expect(transform(css)).toBe(expected);
    expect(transform(expected)).toBe(expected);
  });
});
