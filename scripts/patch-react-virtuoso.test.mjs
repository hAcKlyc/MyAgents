import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { patchReactVirtuoso } from './patch-react-virtuoso.mjs';

const installed = resolve(import.meta.dirname, '../node_modules/react-virtuoso');
const names = ['index.mjs', 'index.cjs', 'index.d.ts'];
const sources = names.map(name => readFileSync(resolve(installed, 'dist', name), 'utf8'));
// Reconstruct each previously shipped byte contract, independently of the installer.
const withoutResizeIntent = source => source
  .replace('{ scrollToIndex: y, cancelScrollToIndex },\n    { shouldCompensateUpwardResize },', '{ scrollToIndex: y, cancelScrollToIndex },\n    k,')
  .replace('      shouldCompensateUpwardResize,\n', '')
  .replace('{scrollToIndex:y,cancelScrollToIndex},{shouldCompensateUpwardResize},', '{scrollToIndex:y,cancelScrollToIndex},k,')
  .replace('minOverscanItemCount:O,shouldCompensateUpwardResize,', 'minOverscanItemCount:O,')
  .replace('    const shouldCompensateUpwardResize = v(null);\n', '')
  .replace('shouldCompensateUpwardResize=v(null),E=vt(x(c,D(i),', 'E=vt(x(c,D(i),')
  .replaceAll(' && it(shouldCompensateUpwardResize)?.() !== false', '')
  .replaceAll('&&it(shouldCompensateUpwardResize)?.()!==false', '')
  .replace('{ deviation: t, shouldCompensateUpwardResize }', '{ deviation: t }')
  .replace('{deviation:t,shouldCompensateUpwardResize}', '{deviation:t}')
  .replace('      shouldCompensateUpwardResize: "shouldCompensateUpwardResize",\n', '')
  .replace('    /** Return false to let an external scroll owner handle upward resizes. */\r\n    shouldCompensateUpwardResize?: () => boolean;\r\n', '')
  .replace('shouldCompensateUpwardResize:"shouldCompensateUpwardResize",', '');
const withoutIndexSettlement = source => withoutResizeIntent(source)
  .replace("  ot(Lt, It, Gt, De),\n  { singleton: !0 }\n);\nfunction Wo(t)", "  ot(Lt, It, Gt),\n  { singleton: !0 }\n);\nfunction Wo(t)")
  .replace("            return f = setTimeout(() => {\n              if (activeRequest !== request) return;\n              S();\n              E.onIndexSettled?.(false);\n            }, 1200), _(c, !0),", "            return f = setTimeout(() => {\n              S();\n            }, 1200), _(c, !0),")
  .replace("              if (activeRequest !== request) return;\n              clearIndexActivity();\n              if (activeRequest !== request) return;\n              activeRequest = null;\n              pt ? (O(\"retrying to scroll to\", { location: E }, ft.DEBUG), _(T, E)) : (_(w, !0), E.onIndexSettled?.(true), O(\"list did not change, scroll successful\", {}, ft.DEBUG));\n            };\n            if (q === \"smooth\") {", "              S(), pt ? (O(\"retrying to scroll to\", { location: E }, ft.DEBUG), _(T, E)) : (_(w, !0), O(\"list did not change, scroll successful\", {}, ft.DEBUG));\n            };\n            if (S(), q === \"smooth\") {")
  .replace("            [request, y, k, u, g, C, z, O],\n            V,\n            N,\n            Z\n          ]) => {\n            const E = request.location, F = $n(E),", "            [E, y, k, u, g, C, z, O],\n            V,\n            N,\n            Z\n          ]) => {\n            const F = $n(E),")
  .replace("    function S() {\n      activeRequest = null;\n      clearIndexActivity();\n    }\n    Y(T, location => {\n      const request = { location };\n      activeRequest = request;\n      clearIndexActivity();\n      if (activeRequest !== request) return;\n      const position = () => {\n        if (activeRequest === request) {\n          h = null;\n          _(positionRequest, request);\n        }\n      };\n      if (it(recalcInProgress)) h = yt(I(P(recalcInProgress), W(value => !value)), position);\n      else position();\n    });\n    return L(\n      I(\n        positionRequest,\n        $(n, x, o, R, l, i, p),", "    return L(\n      I(\n        T,\n        $(n, x, o, R, l, i, p),")
  .replace("    { log: p },\n    { recalcInProgress }\n  ]) => {\n    const T = U(), w = U(), R = v(0), positionRequest = U();\n    let h = null, f = null, a = null, activeRequest = null;\n    function clearIndexActivity() {", "    { log: p }\n  ]) => {\n    const T = U(), w = U(), R = v(0);\n    let h = null, f = null, a = null;\n    function S() {")
  .replace("ot(Lt,xt,Wt,je),{singleton:!0});function Vo(t)", "ot(Lt,xt,Wt),{singleton:!0});function Vo(t)")
  .replace("return f=setTimeout(()=>{if(activeRequest!==request)return;S();H.onIndexSettled?.(false)},1200),j(c,!0),", "return f=setTimeout(()=>{S()},1200),j(c,!0),")
  .replace("const Ft=pt=>{if(activeRequest!==request)return;clearIndexActivity();if(activeRequest!==request)return;activeRequest=null;pt?(O(\"retrying to scroll to\",{location:H},dt.DEBUG),j(T,H)):(j(w,!0),H.onIndexSettled?.(true),O(\"list did not change, scroll successful\",{},dt.DEBUG))};if(q===\"smooth\")", "const Ft=pt=>{S(),pt?(O(\"retrying to scroll to\",{location:H},dt.DEBUG),j(T,H)):(j(w,!0),O(\"list did not change, scroll successful\",{},dt.DEBUG))};if(S(),q===\"smooth\")")
  .replace("B(([[request,y,k,u,g,C,z,O],G,_,Z])=>{const H=request.location,F=Nn(H),", "B(([[H,y,k,u,g,C,z,O],G,_,Z])=>{const F=Nn(H),")
  .replace("j(c,!1)}function S(){activeRequest=null;clearIndexActivity()}Y(T,location=>{const request={location};activeRequest=request;clearIndexActivity();if(activeRequest!==request)return;const position=()=>{if(activeRequest===request){h=null;j(positionRequest,request)}};if(it(recalcInProgress))h=yt(x(P(recalcInProgress),W(value=>!value)),position);else position()});return L(x(positionRequest,D(n,I,o,E,l,i,p)", "j(c,!1)}return L(x(T,D(n,I,o,E,l,i,p)")
  .replace("{log:p},{recalcInProgress}])=>{const T=$(),w=$(),E=v(0),positionRequest=$();let h=null,f=null,a=null,activeRequest=null;function clearIndexActivity(){", "{log:p}])=>{const T=$(),w=$(),E=v(0);let h=null,f=null,a=null;function S(){");
const fractionalRepair = source => withoutIndexSettlement(source)
  .replace('      scrollTo: d,\n      smoothScrollTargetReached: m,', '      scrollTo: d,\n      scrollBy: cancelOnScrollBy,\n      smoothScrollTargetReached: m,')
  .replace('    }\n    return L(\n      I(\n        T,\n        $(n, x, o, R, l, i, p),', '    }\n    Y(cancelOnScrollBy, S);\n    return L(\n      I(\n        T,\n        $(n, x, o, R, l, i, p),')
  .replace('      const imperativeBy = S === "scrollBy" && f.cancelScrollToIndex !== void 0;\n      if (S === "scrollTo" || imperativeBy) f.cancelScrollToIndex?.();\n      const y = f[e.methods[S]];\n      _(y, imperativeBy ? { ...E, imperativeBy } : E);', '      if (S === "scrollTo") f.cancelScrollToIndex?.();\n      const y = f[e.methods[S]];\n      _(y, E);')
  .replace('  function x({ imperativeBy, ...p }) {\n    if (imperativeBy) {\n      const wasSmooth = l.current !== null;\n      if (c.current !== null) clearTimeout(c.current);\n      c.current = null;\n      l.current = null;\n      if (!p.top && !p.left && !wasSmooth) return;\n    }\n    s === !0', '  function x(p) {\n    if (c.current !== null) clearTimeout(c.current);\n    c.current = null;\n    l.current = null;\n    s === !0')
  .replace('I(ze(I(n, W(hasScrollDistance), Bt(!0)), I(n, W(hasScrollDistance), Bt(!1), dn(200))), et())', 'I(ze(I(n, Bt(!0)), I(n, Bt(!1), dn(200))), et())')
  .replace('Mo = 0, hasScrollDistance = location => Boolean(location.top || location.left), pe', 'Mo = 0, pe')
  .replace('scrollingInProgress:c,scrollTo:d,smoothScrollTargetReached:m,viewportHeight:I', 'scrollingInProgress:c,scrollTo:d,scrollBy:cancelOnScrollBy,smoothScrollTargetReached:m,viewportHeight:I')
  .replace('j(c,!1)}return L(x(T,D(n,I,o,E,l,i,p)', 'j(c,!1)}Y(cancelOnScrollBy,S);return L(x(T,D(n,I,o,E,l,i,p)')
  .replace('a[S]=H=>{const imperativeBy=S==="scrollBy"&&f.cancelScrollToIndex!==void 0;if(S==="scrollTo"||imperativeBy)f.cancelScrollToIndex?.();const y=f[e.methods[S]];j(y,imperativeBy?{...H,imperativeBy}:H)', 'a[S]=H=>{if(S==="scrollTo")f.cancelScrollToIndex?.();const y=f[e.methods[S]];j(y,H)')
  .replace('function I({imperativeBy,...p}){if(imperativeBy){const wasSmooth=l.current!==null;if(c.current!==null)clearTimeout(c.current);c.current=null;l.current=null;if(!p.top&&!p.left&&!wasSmooth)return}s===!0', 'function I(p){if(c.current!==null)clearTimeout(c.current);c.current=null;l.current=null;s===!0')
  .replace('T=ht(x(ke(x(n,W(hasScrollDistance),Bt(!0)),x(n,W(hasScrollDistance),Bt(!1),an(200))),et()),!1)', 'T=ht(x(ke(x(n,Bt(!0)),x(n,Bt(!1),an(200))),et()),!1)')
  .replace('Wo=0,hasScrollDistance=location=>Boolean(location.top||location.left),fe', 'Wo=0,fe');
const navigationRepair = source => fractionalRepair(source)
  .replace("  const extent = A(\"totalListHeight\") + a;\n  const endPadding = !r && !s && !h ? Math.ceil(extent) - extent : 0;\n  const E = A(\"EmptyPlaceholder\"), y = A(\"ScrollSeekPlaceholder\") ?? rr,", "  const E = A(\"EmptyPlaceholder\"), y = A(\"ScrollSeekPlaceholder\") ?? rr,")
  .replace("paddingBottom: n.offsetBottom + endPadding,", "paddingBottom: n.offsetBottom,")
  .replace("height: Math.ceil(scrollExtent), width: 1", "height: scrollExtent, width: 1")
  .replace("const e = A(\"HeaderComponent\"), n = Ct(\"headerHeight\"), o = A(\"HeaderFooterTag\"), r = kt(\n    H.useMemo(\n      () => (i) => {\n        n(i.getBoundingClientRect().height);", "const e = A(\"HeaderComponent\"), n = Ct(\"headerHeight\"), o = A(\"HeaderFooterTag\"), r = kt(\n    H.useMemo(\n      () => (i) => {\n        n(Et(i, \"height\"));")
  .replace("const e = A(\"FooterComponent\"), n = Ct(\"footerHeight\"), o = A(\"HeaderFooterTag\"), r = kt(\n    H.useMemo(\n      () => (i) => {\n        n(i.getBoundingClientRect().height);", "const e = A(\"FooterComponent\"), n = Ct(\"footerHeight\"), o = A(\"HeaderFooterTag\"), r = kt(\n    H.useMemo(\n      () => (i) => {\n        n(Et(i, \"height\"));")
  .replace("T = v((u, g) => u.getBoundingClientRect()[Fo[g]])", "T = v((u, g) => Et(u, Fo[g]))")
  .replace("const extent=A(\"totalListHeight\")+a;const endPadding=!r&&!s&&!h?Math.ceil(extent)-extent:0;const H=A(\"EmptyPlaceholder\"),y=A(\"ScrollSeekPlaceholder\")??nr,", "const H=A(\"EmptyPlaceholder\"),y=A(\"ScrollSeekPlaceholder\")??nr,")
  .replace("paddingBottom:n.offsetBottom+endPadding,", "paddingBottom:n.offsetBottom,")
  .replace("height:Math.ceil(scrollExtent),width:1", "height:scrollExtent,width:1")
  .replace("const e=A(\"HeaderComponent\"),n=Ct(\"headerHeight\"),o=A(\"HeaderFooterTag\"),r=kt(b.useMemo(()=>i=>{n(i.getBoundingClientRect().height)", "const e=A(\"HeaderComponent\"),n=Ct(\"headerHeight\"),o=A(\"HeaderFooterTag\"),r=kt(b.useMemo(()=>i=>{n(Et(i,\"height\"))")
  .replace("const e=A(\"FooterComponent\"),n=Ct(\"footerHeight\"),o=A(\"HeaderFooterTag\"),r=kt(b.useMemo(()=>i=>{n(i.getBoundingClientRect().height)", "const e=A(\"FooterComponent\"),n=Ct(\"footerHeight\"),o=A(\"HeaderFooterTag\"),r=kt(b.useMemo(()=>i=>{n(Et(i,\"height\"))")
  .replace("v((u,g)=>u.getBoundingClientRect()[Lo[g]])", "v((u,g)=>Et(u,Lo[g]))");
const extentRepair = source => navigationRepair(source)
  .replace("      cancelScrollToIndex: S,\n      scrollTargetReached: w,", "      scrollTargetReached: w,")
  .replace("    { scrollToIndex: y, cancelScrollToIndex },", "    { scrollToIndex: y },")
  .replace("      scrollToIndex: y,\n      cancelScrollToIndex,", "      scrollToIndex: y,")
  .replace("      if (S === \"scrollTo\") f.cancelScrollToIndex?.();\n      const y = f[e.methods[S]];", "      const y = f[e.methods[S]];")
  .replace("    const w = p.behavior === \"smooth\", wasSmooth = l.current !== null;\n    if (c.current !== null) clearTimeout(c.current);\n    c.current = null;\n    l.current = null;", "    const w = p.behavior === \"smooth\";")
  .replace("      if (wasSmooth) T.scrollTo(s === !0 ? { left: f, behavior: \"auto\" } : { top: f, behavior: \"auto\" });\n      t({ scrollHeight: h, scrollTop: f, viewportHeight: R }), w && e(!0);", "      t({ scrollHeight: h, scrollTop: f, viewportHeight: R }), w && e(!0);")
  .replace("  function x(p) {\n    if (c.current !== null) clearTimeout(c.current);\n    c.current = null;\n    l.current = null;\n    s === !0", "  function x(p) {\n    s === !0")
  .replace("{cancelScrollToIndex:S,scrollTargetReached:w,scrollToIndex:T,topListHeight:E}", "{scrollTargetReached:w,scrollToIndex:T,topListHeight:E}")
  .replace("{scrollToIndex:y,cancelScrollToIndex},k,", "{scrollToIndex:y},k,")
  .replace("scrollToIndex:y,cancelScrollToIndex,statefulTotalCount:", "scrollToIndex:y,statefulTotalCount:")
  .replace("a[S]=H=>{if(S===\"scrollTo\")f.cancelScrollToIndex?.();const y=f[e.methods[S]];", "a[S]=H=>{const y=f[e.methods[S]];")
  .replace("const w=p.behavior===\"smooth\",wasSmooth=l.current!==null;if(c.current!==null)clearTimeout(c.current);c.current=null;l.current=null;let E,h,f;", "const w=p.behavior===\"smooth\";let E,h,f;")
  .replace("p.top===f){if(wasSmooth)T.scrollTo(s===!0?{left:f,behavior:\"auto\"}:{top:f,behavior:\"auto\"});t({scrollHeight:h,scrollTop:f,viewportHeight:E})", "p.top===f){t({scrollHeight:h,scrollTop:f,viewportHeight:E})")
  .replace("function I(p){if(c.current!==null)clearTimeout(c.current);c.current=null;l.current=null;s===!0&&(p={...p.behavior", "function I(p){s===!0&&(p={...p.behavior");
const previous = source => extentRepair(source)
  .replace('  const scrollExtent = A("totalListHeight") + A("deviation");\n', '')
  .replace('const scrollExtent=A("totalListHeight")+A("deviation");', '')
  .replace('children: [t, !s && G("div", { "data-virtuoso-scroll-extent": true, "aria-hidden": true, style: { position: "absolute", top: 0, height: scrollExtent, width: 1, pointerEvents: "none" } })]', 'children: t')
  .replace('children:[t,!s&&V.jsx("div",{"data-virtuoso-scroll-extent":true,"aria-hidden":true,style:{position:"absolute",top:0,height:scrollExtent,width:1,pointerEvents:"none"}})]', 'children:t');
const original = source => previous(source)
  .replace('      scrollBy: cancelOnScrollBy,\n', '')
  .replace('    Y(cancelOnScrollBy, S);\n', '')
  .replace('scrollBy:cancelOnScrollBy,', '')
  .replace('Y(cancelOnScrollBy,S);', '');
function fixture(run) {
  const directory = mkdtempSync(resolve(tmpdir(), 'myagents-virtuoso-patch-'));
  try {
    mkdirSync(resolve(directory, 'dist'));
    writeFileSync(resolve(directory, 'package.json'), JSON.stringify({ name: 'react-virtuoso', version: '4.18.3' }));
    names.forEach((name, index) => writeFileSync(resolve(directory, 'dist', name), original(sources[index])));
    run(directory);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

test('installed dependency is repaired before tests consume it', () => patchReactVirtuoso(installed, true));
test('repairs both module formats and the prop declaration with exact idempotent reruns', () => fixture(directory => {
  assert.throws(() => patchReactVirtuoso(directory, true), /npm run postinstall/);
  patchReactVirtuoso(directory);
  patchReactVirtuoso(directory);
  patchReactVirtuoso(directory, true);
  names.forEach((name, index) => assert.equal(readFileSync(resolve(directory, 'dist', name), 'utf8'), sources[index]));
}));
test('upgrades the previously installed cancellation patch without reinstalling', () => fixture(directory => {
  names.forEach((name, index) => writeFileSync(resolve(directory, 'dist', name), previous(sources[index])));
  assert.throws(() => patchReactVirtuoso(directory, true), /npm run postinstall/);
  patchReactVirtuoso(directory);
  patchReactVirtuoso(directory, true);
  names.forEach((name, index) => assert.equal(readFileSync(resolve(directory, 'dist', name), 'utf8'), sources[index]));
}));
test('upgrades the extent repair while retaining internal index measurements', () => fixture(directory => {
  names.forEach((name, index) => writeFileSync(resolve(directory, 'dist', name), extentRepair(sources[index])));
  assert.throws(() => patchReactVirtuoso(directory, true), /npm run postinstall/);
  patchReactVirtuoso(directory);
  patchReactVirtuoso(directory, true);
  names.forEach((name, index) => assert.equal(readFileSync(resolve(directory, 'dist', name), 'utf8'), sources[index]));
}));
test('upgrades the navigation repair to one coherent fractional geometry model', () => fixture(directory => {
  names.forEach((name, index) => writeFileSync(resolve(directory, 'dist', name), navigationRepair(sources[index])));
  assert.throws(() => patchReactVirtuoso(directory, true), /npm run postinstall/);
  patchReactVirtuoso(directory);
  patchReactVirtuoso(directory, true);
  names.forEach((name, index) => assert.equal(readFileSync(resolve(directory, 'dist', name), 'utf8'), sources[index]));
}));
test('upgrades the fractional geometry repair without cancelling index work on internal scrollBy', () => fixture(directory => {
  names.forEach((name, index) => writeFileSync(resolve(directory, 'dist', name), fractionalRepair(sources[index])));
  assert.throws(() => patchReactVirtuoso(directory, true), /npm run postinstall/);
  patchReactVirtuoso(directory);
  patchReactVirtuoso(directory, true);
  names.forEach((name, index) => assert.equal(readFileSync(resolve(directory, 'dist', name), 'utf8'), sources[index]));
}));
test('upgrades the prior patch with the optional upward resize policy', () => fixture(directory => {
  names.forEach((name, index) => writeFileSync(resolve(directory, 'dist', name), withoutResizeIntent(sources[index])));
  patchReactVirtuoso(directory);
  patchReactVirtuoso(directory, true);
  names.forEach((name, index) => assert.equal(readFileSync(resolve(directory, 'dist', name), 'utf8'), sources[index]));
}));
test('rejects changed distribution bytes before modifying other outputs', () => fixture(directory => {
  writeFileSync(resolve(directory, 'dist/index.cjs'), 'unexpected source');
  assert.throws(() => patchReactVirtuoso(directory), /Unexpected react-virtuoso/);
  assert.equal(readFileSync(resolve(directory, 'dist/index.mjs'), 'utf8'), original(sources[0]));
}));
test('requires explicit review when the dependency version changes', () => fixture(directory => {
  writeFileSync(resolve(directory, 'package.json'), JSON.stringify({ name: 'react-virtuoso', version: '4.18.4' }));
  assert.throws(() => patchReactVirtuoso(directory), /Review the scroll regressions/);
  assert.equal(readFileSync(resolve(directory, 'dist/index.mjs'), 'utf8'), original(sources[0]));
}));
