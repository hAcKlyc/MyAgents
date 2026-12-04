// react-virtuoso 4.18.3: a newer pixel scroll must cancel the older index
// navigation's listRefresh / smooth-target retry subscriptions. Otherwise upward
// user input stops the native animation but a late measurement replays the jump.
// Only imperative pixel calls revoke the index owner. The library's geometry
// corrections use the same channels and must retain its measurement transaction.
// An imperative zero-distance scrollBy cancels a pending jump without telling
// the direction detector that the user's wheel is programmatic scrolling.
// Wait for prepend geometry at the index owner, then settle only the active
// command. Unsubscribing from URX alone does not revoke a queued timer callback.
// WebKit also clamps scrollTop while React removes range items before updating
// the list padding. Project the virtualizer's existing totalListHeight + deviation
// as an absolute, non-measuring viewport child, keeping the scroll extent intact
// through that commit. Do NOT constrain the measured list: that hides shrinkage
// from its ResizeObserver. Rows, header and footer still size naturally.
// Keep row/header/footer measurements fractional. Round only the complete
// element-scroll extent, projecting the remainder into existing trailing list
// padding (outside measured children). Model and natural layout then agree and
// the footer does not drift against integer native scroll coordinates.
// Ask the consuming list whether upward resize compensation is allowed.
// A browser clamp during bottom following is not a user reading gesture.
// Remove these patches once upstream passes verify-chat-scroll.mjs.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const patches = {
  "index.mjs": {
    "original": "92312b36ddbba75a6b162389962cb8890bf7faed340bc63201dcd1d439ed1729",
    "repaired": "9319e7d80dc40a07d1979433c78e5314a489a4c1e9de326a7db2fdc15ecfea56",
    "changes": [
      [
        "      scrollTo: d,\n      scrollBy: cancelOnScrollBy,\n      smoothScrollTargetReached: m,",
        "      scrollTo: d,\n      smoothScrollTargetReached: m,"
      ],
      [
        "    }\n    Y(cancelOnScrollBy, S);\n    return L(\n      I(\n        T,\n        $(n, x, o, R, l, i, p),",
        "    }\n    return L(\n      I(\n        T,\n        $(n, x, o, R, l, i, p),"
      ],
      [
        "    { log: p }\n  ]) => {\n    const T = U(), w = U(), R = v(0);\n    let h = null, f = null, a = null;\n    function S() {",
        "    { log: p },\n    { recalcInProgress }\n  ]) => {\n    const T = U(), w = U(), R = v(0), positionRequest = U();\n    let h = null, f = null, a = null, activeRequest = null;\n    function clearIndexActivity() {"
      ],
      [
        "    return L(\n      I(\n        T,\n        $(n, x, o, R, l, i, p),",
        "    function S() {\n      activeRequest = null;\n      clearIndexActivity();\n    }\n    Y(T, location => {\n      const request = { location };\n      activeRequest = request;\n      clearIndexActivity();\n      if (activeRequest !== request) return;\n      const position = () => {\n        if (activeRequest === request) {\n          h = null;\n          _(positionRequest, request);\n        }\n      };\n      if (it(recalcInProgress)) h = yt(I(P(recalcInProgress), W(value => !value)), position);\n      else position();\n    });\n    return L(\n      I(\n        positionRequest,\n        $(n, x, o, R, l, i, p),"
      ],
      [
        "            [E, y, k, u, g, C, z, O],\n            V,\n            N,\n            Z\n          ]) => {\n            const F = $n(E),",
        "            [request, y, k, u, g, C, z, O],\n            V,\n            N,\n            Z\n          ]) => {\n            const E = request.location, F = $n(E),"
      ],
      [
        "const fr = ({ children: t }) => {",
        "const fr = ({ children: t }) => {\n  const scrollExtent = A(\"totalListHeight\") + A(\"deviation\");"
      ],
      [
        "style: Jt(r), children: t",
        "style: Jt(r), children: [t, !s && G(\"div\", { \"data-virtuoso-scroll-extent\": true, \"aria-hidden\": true, style: { position: \"absolute\", top: 0, height: scrollExtent, width: 1, pointerEvents: \"none\" } })]"
      ],
      [
        "      scrollTargetReached: w,",
        "      cancelScrollToIndex: S,\n      scrollTargetReached: w,"
      ],
      [
        "              S(), pt ? (O(\"retrying to scroll to\", { location: E }, ft.DEBUG), _(T, E)) : (_(w, !0), O(\"list did not change, scroll successful\", {}, ft.DEBUG));\n            };\n            if (S(), q === \"smooth\") {",
        "              if (activeRequest !== request) return;\n              clearIndexActivity();\n              if (activeRequest !== request) return;\n              activeRequest = null;\n              pt ? (O(\"retrying to scroll to\", { location: E }, ft.DEBUG), _(T, E)) : (_(w, !0), E.onIndexSettled?.(true), O(\"list did not change, scroll successful\", {}, ft.DEBUG));\n            };\n            if (q === \"smooth\") {"
      ],
      [
        "            return f = setTimeout(() => {\n              S();\n            }, 1200), _(c, !0),",
        "            return f = setTimeout(() => {\n              if (activeRequest !== request) return;\n              S();\n              E.onIndexSettled?.(false);\n            }, 1200), _(c, !0),"
      ],
      [
        "  ot(Lt, It, Gt),\n  { singleton: !0 }\n);\nfunction Wo(t)",
        "  ot(Lt, It, Gt, De),\n  { singleton: !0 }\n);\nfunction Wo(t)"
      ],
      [
        "    { scrollToIndex: y },",
        "    { scrollToIndex: y, cancelScrollToIndex },"
      ],
      [
        "      scrollToIndex: y,",
        "      scrollToIndex: y,\n      cancelScrollToIndex,"
      ],
      [
        [
          "      if (S === \"scrollTo\") f.cancelScrollToIndex?.();\n      const y = f[e.methods[S]];\n      _(y, E);",
          "      const y = f[e.methods[S]];\n      _(y, E);"
        ],
        "      const imperativeBy = S === \"scrollBy\" && f.cancelScrollToIndex !== void 0;\n      if (S === \"scrollTo\" || imperativeBy) f.cancelScrollToIndex?.();\n      const y = f[e.methods[S]];\n      _(y, imperativeBy ? { ...E, imperativeBy } : E);"
      ],
      [
        "    const w = p.behavior === \"smooth\";",
        "    const w = p.behavior === \"smooth\", wasSmooth = l.current !== null;\n    if (c.current !== null) clearTimeout(c.current);\n    c.current = null;\n    l.current = null;"
      ],
      [
        "      t({ scrollHeight: h, scrollTop: f, viewportHeight: R }), w && e(!0);",
        "      if (wasSmooth) T.scrollTo(s === !0 ? { left: f, behavior: \"auto\" } : { top: f, behavior: \"auto\" });\n      t({ scrollHeight: h, scrollTop: f, viewportHeight: R }), w && e(!0);"
      ],
      [
        [
          "  function x(p) {\n    if (c.current !== null) clearTimeout(c.current);\n    c.current = null;\n    l.current = null;\n    s === !0",
          "  function x(p) {\n    s === !0"
        ],
        "  function x({ imperativeBy, ...p }) {\n    if (imperativeBy) {\n      const wasSmooth = l.current !== null;\n      if (c.current !== null) clearTimeout(c.current);\n      c.current = null;\n      l.current = null;\n      if (!p.top && !p.left && !wasSmooth) return;\n    }\n    s === !0"
      ],
      [
        "    I(ze(I(n, Bt(!0)), I(n, Bt(!1), dn(200))), et()),",
        "    I(ze(I(n, W(hasScrollDistance), Bt(!0)), I(n, W(hasScrollDistance), Bt(!1), dn(200))), et()),"
      ],
      [
        "}, Mo = 0, pe = j(",
        "}, Mo = 0, hasScrollDistance = location => Boolean(location.top || location.left), pe = j("
      ],
      [
        "  const E = A(\"EmptyPlaceholder\"), y = A(\"ScrollSeekPlaceholder\") ?? rr,",
        "  const extent = A(\"totalListHeight\") + a;\n  const endPadding = !r && !s && !h ? Math.ceil(extent) - extent : 0;\n  const E = A(\"EmptyPlaceholder\"), y = A(\"ScrollSeekPlaceholder\") ?? rr,"
      ],
      [
        "paddingBottom: n.offsetBottom,",
        "paddingBottom: n.offsetBottom + endPadding,"
      ],
      [
        "height: scrollExtent, width: 1",
        "height: Math.ceil(scrollExtent), width: 1"
      ],
      [
        "const e = A(\"HeaderComponent\"), n = Ct(\"headerHeight\"), o = A(\"HeaderFooterTag\"), r = kt(\n    H.useMemo(\n      () => (i) => {\n        n(Et(i, \"height\"));",
        "const e = A(\"HeaderComponent\"), n = Ct(\"headerHeight\"), o = A(\"HeaderFooterTag\"), r = kt(\n    H.useMemo(\n      () => (i) => {\n        n(i.getBoundingClientRect().height);"
      ],
      [
        "const e = A(\"FooterComponent\"), n = Ct(\"footerHeight\"), o = A(\"HeaderFooterTag\"), r = kt(\n    H.useMemo(\n      () => (i) => {\n        n(Et(i, \"height\"));",
        "const e = A(\"FooterComponent\"), n = Ct(\"footerHeight\"), o = A(\"HeaderFooterTag\"), r = kt(\n    H.useMemo(\n      () => (i) => {\n        n(i.getBoundingClientRect().height);"
      ],
      [
        "T = v((u, g) => Et(u, Fo[g]))",
        "T = v((u, g) => u.getBoundingClientRect()[Fo[g]])"
      ],
      [
        "    const R = vt(\n      I(\n        c,\n        $(i),",
        "    const shouldCompensateUpwardResize = v(null);\n    const R = vt(\n      I(\n        c,\n        $(i),"
      ],
      [
        "W(([, f, a, S, , , E]) => !E && !S && f !== 0 && a === ue),",
        "W(([, f, a, S, , , E]) => !E && !S && f !== 0 && a === ue && it(shouldCompensateUpwardResize)?.() !== false),"
      ],
      [
        "), { deviation: t };\n  },\n  ot(It, pe, Ut, Lt, Gt, De)",
        "), { deviation: t, shouldCompensateUpwardResize };\n  },\n  ot(It, pe, Ut, Lt, Gt, De)"
      ],
      [
        "      followOutput: \"followOutput\",\n      scrollIntoViewOnChange",
        "      followOutput: \"followOutput\",\n      shouldCompensateUpwardResize: \"shouldCompensateUpwardResize\",\n      scrollIntoViewOnChange"
      ],
      [
        "    { scrollToIndex: y, cancelScrollToIndex },\n    k,\n    { topItemCount: u },",
        "    { scrollToIndex: y, cancelScrollToIndex },\n    { shouldCompensateUpwardResize },\n    { topItemCount: u },"
      ],
      [
        "      minOverscanItemCount: O,\n      scrollToIndex: y,",
        "      minOverscanItemCount: O,\n      shouldCompensateUpwardResize,\n      scrollToIndex: y,"
      ]
    ],
    "previous": [
      "04f92cbe47c325f12186503303cc576e116019f5e3a40819eef1d8400687aada",
      "ffa93e7e28e03b003e2cd742b24e404e87d9fa3be8032d6e154ef94ef20d7429",
      "a0e01cf265391f9d99d0baa496b6f75d93caf6c5e8217f4f3912667029fbc1a7",
      "b46cc9dd63ddb26bd84a59cfb0c31c71a9b462a0845fc964c08998c44219eca8",
      "76e9dda9cc0cea2bd62dc4334796145298dd1aeec2950b7e1784a925a4759f7e"
    ]
  },
  "index.cjs": {
    "original": "47bb8592d307cb2847ceec6d5a0a8661004a99344a42c46c30007d0f120b71b7",
    "repaired": "549ce65a23f7acf782589dc0e4e11f90e33be201e8300f7f6b38ae1ac9a80392",
    "changes": [
      [
        "scrollingInProgress:c,scrollTo:d,scrollBy:cancelOnScrollBy,smoothScrollTargetReached:m,viewportHeight:I",
        "scrollingInProgress:c,scrollTo:d,smoothScrollTargetReached:m,viewportHeight:I"
      ],
      [
        "j(c,!1)}Y(cancelOnScrollBy,S);return L(x(T,D(n,I,o,E,l,i,p)",
        "j(c,!1)}return L(x(T,D(n,I,o,E,l,i,p)"
      ],
      [
        "{log:p}])=>{const T=$(),w=$(),E=v(0);let h=null,f=null,a=null;function S(){",
        "{log:p},{recalcInProgress}])=>{const T=$(),w=$(),E=v(0),positionRequest=$();let h=null,f=null,a=null,activeRequest=null;function clearIndexActivity(){"
      ],
      [
        "j(c,!1)}return L(x(T,D(n,I,o,E,l,i,p)",
        "j(c,!1)}function S(){activeRequest=null;clearIndexActivity()}Y(T,location=>{const request={location};activeRequest=request;clearIndexActivity();if(activeRequest!==request)return;const position=()=>{if(activeRequest===request){h=null;j(positionRequest,request)}};if(it(recalcInProgress))h=yt(x(P(recalcInProgress),W(value=>!value)),position);else position()});return L(x(positionRequest,D(n,I,o,E,l,i,p)"
      ],
      [
        "B(([[H,y,k,u,g,C,z,O],G,_,Z])=>{const F=Nn(H),",
        "B(([[request,y,k,u,g,C,z,O],G,_,Z])=>{const H=request.location,F=Nn(H),"
      ],
      [
        "const ar=({children:t})=>{",
        "const ar=({children:t})=>{const scrollExtent=A(\"totalListHeight\")+A(\"deviation\");"
      ],
      [
        "style:Zt(r),children:t",
        "style:Zt(r),children:[t,!s&&V.jsx(\"div\",{\"data-virtuoso-scroll-extent\":true,\"aria-hidden\":true,style:{position:\"absolute\",top:0,height:scrollExtent,width:1,pointerEvents:\"none\"}})]"
      ],
      [
        "{scrollTargetReached:w,scrollToIndex:T,topListHeight:E}",
        "{cancelScrollToIndex:S,scrollTargetReached:w,scrollToIndex:T,topListHeight:E}"
      ],
      [
        "const Ft=pt=>{S(),pt?(O(\"retrying to scroll to\",{location:H},dt.DEBUG),j(T,H)):(j(w,!0),O(\"list did not change, scroll successful\",{},dt.DEBUG))};if(S(),q===\"smooth\")",
        "const Ft=pt=>{if(activeRequest!==request)return;clearIndexActivity();if(activeRequest!==request)return;activeRequest=null;pt?(O(\"retrying to scroll to\",{location:H},dt.DEBUG),j(T,H)):(j(w,!0),H.onIndexSettled?.(true),O(\"list did not change, scroll successful\",{},dt.DEBUG))};if(q===\"smooth\")"
      ],
      [
        "return f=setTimeout(()=>{S()},1200),j(c,!0),",
        "return f=setTimeout(()=>{if(activeRequest!==request)return;S();H.onIndexSettled?.(false)},1200),j(c,!0),"
      ],
      [
        "ot(Lt,xt,Wt),{singleton:!0});function Vo(t)",
        "ot(Lt,xt,Wt,je),{singleton:!0});function Vo(t)"
      ],
      [
        "{scrollToIndex:y},k,",
        "{scrollToIndex:y,cancelScrollToIndex},k,"
      ],
      [
        "scrollToIndex:y,statefulTotalCount:",
        "scrollToIndex:y,cancelScrollToIndex,statefulTotalCount:"
      ],
      [
        [
          "a[S]=H=>{if(S===\"scrollTo\")f.cancelScrollToIndex?.();const y=f[e.methods[S]];j(y,H)",
          "a[S]=H=>{const y=f[e.methods[S]];j(y,H)"
        ],
        "a[S]=H=>{const imperativeBy=S===\"scrollBy\"&&f.cancelScrollToIndex!==void 0;if(S===\"scrollTo\"||imperativeBy)f.cancelScrollToIndex?.();const y=f[e.methods[S]];j(y,imperativeBy?{...H,imperativeBy}:H)"
      ],
      [
        "const w=p.behavior===\"smooth\";let E,h,f;",
        "const w=p.behavior===\"smooth\",wasSmooth=l.current!==null;if(c.current!==null)clearTimeout(c.current);c.current=null;l.current=null;let E,h,f;"
      ],
      [
        "p.top===f){t({scrollHeight:h,scrollTop:f,viewportHeight:E})",
        "p.top===f){if(wasSmooth)T.scrollTo(s===!0?{left:f,behavior:\"auto\"}:{top:f,behavior:\"auto\"});t({scrollHeight:h,scrollTop:f,viewportHeight:E})"
      ],
      [
        [
          "function I(p){if(c.current!==null)clearTimeout(c.current);c.current=null;l.current=null;s===!0&&(p={...p.behavior",
          "function I(p){s===!0&&(p={...p.behavior"
        ],
        "function I({imperativeBy,...p}){if(imperativeBy){const wasSmooth=l.current!==null;if(c.current!==null)clearTimeout(c.current);c.current=null;l.current=null;if(!p.top&&!p.left&&!wasSmooth)return}s===!0&&(p={...p.behavior"
      ],
      [
        "T=ht(x(ke(x(n,Bt(!0)),x(n,Bt(!1),an(200))),et()),!1)",
        "T=ht(x(ke(x(n,W(hasScrollDistance),Bt(!0)),x(n,W(hasScrollDistance),Bt(!1),an(200))),et()),!1)"
      ],
      [
        "},Wo=0,fe=K(",
        "},Wo=0,hasScrollDistance=location=>Boolean(location.top||location.left),fe=K("
      ],
      [
        "const H=A(\"EmptyPlaceholder\"),y=A(\"ScrollSeekPlaceholder\")??nr,",
        "const extent=A(\"totalListHeight\")+a;const endPadding=!r&&!s&&!h?Math.ceil(extent)-extent:0;const H=A(\"EmptyPlaceholder\"),y=A(\"ScrollSeekPlaceholder\")??nr,"
      ],
      [
        "paddingBottom:n.offsetBottom,",
        "paddingBottom:n.offsetBottom+endPadding,"
      ],
      [
        "height:scrollExtent,width:1",
        "height:Math.ceil(scrollExtent),width:1"
      ],
      [
        "const e=A(\"HeaderComponent\"),n=Ct(\"headerHeight\"),o=A(\"HeaderFooterTag\"),r=kt(b.useMemo(()=>i=>{n(Et(i,\"height\"))",
        "const e=A(\"HeaderComponent\"),n=Ct(\"headerHeight\"),o=A(\"HeaderFooterTag\"),r=kt(b.useMemo(()=>i=>{n(i.getBoundingClientRect().height)"
      ],
      [
        "const e=A(\"FooterComponent\"),n=Ct(\"footerHeight\"),o=A(\"HeaderFooterTag\"),r=kt(b.useMemo(()=>i=>{n(Et(i,\"height\"))",
        "const e=A(\"FooterComponent\"),n=Ct(\"footerHeight\"),o=A(\"HeaderFooterTag\"),r=kt(b.useMemo(()=>i=>{n(i.getBoundingClientRect().height)"
      ],
      [
        "v((u,g)=>Et(u,Lo[g]))",
        "v((u,g)=>u.getBoundingClientRect()[Lo[g]])"
      ],
      [
        "{recalcInProgress:w}])=>{const E=vt(x(c,D(i),",
        "{recalcInProgress:w}])=>{const shouldCompensateUpwardResize=v(null),E=vt(x(c,D(i),"
      ],
      [
        "W(([,f,a,S,,,H])=>!H&&!S&&f!==0&&a===le)",
        "W(([,f,a,S,,,H])=>!H&&!S&&f!==0&&a===le&&it(shouldCompensateUpwardResize)?.()!==false)"
      ],
      [
        "{deviation:t}},ot(xt,fe,Nt,Lt,Wt,je))",
        "{deviation:t,shouldCompensateUpwardResize}},ot(xt,fe,Nt,Lt,Wt,je))"
      ],
      [
        "followOutput:\"followOutput\",scrollIntoViewOnChange",
        "followOutput:\"followOutput\",shouldCompensateUpwardResize:\"shouldCompensateUpwardResize\",scrollIntoViewOnChange"
      ],
      [
        "{scrollToIndex:y,cancelScrollToIndex},k,{topItemCount:u}",
        "{scrollToIndex:y,cancelScrollToIndex},{shouldCompensateUpwardResize},{topItemCount:u}"
      ],
      [
        "listState:z,minOverscanItemCount:O,scrollToIndex:y,",
        "listState:z,minOverscanItemCount:O,shouldCompensateUpwardResize,scrollToIndex:y,"
      ]
    ],
    "previous": [
      "9f6138ba739147e5c5301740070ea51b0df95564b3b02a848b75760734658c01",
      "82502785b5941562dfd95711a046d93980cbdafee156418a1b446b9f59e33b3b",
      "6bf9bd817e5ba78198f9b83370d65b8ea6b04c02b999ec98acf925779f867af6",
      "a45404b8f7a090805439919cf418149a32b0a923d56475a4ae278cc35c183571",
      "8c5e4b3d957a88ae7a8861e5db62708eb622f289959e06e02a0038546bc6861f"
    ]
  },
  "index.d.ts": {
    "original": "c53020d3de0078f2edf4ca9daf7b54e42806a54c6af76539496e859aa78c19da",
    "repaired": "8ff06a09162e85eb8449df12a4189dc7cf0777d7a6a8049f4632763a8e2a23ee",
    "changes": [
      [
        "export declare interface VirtuosoProps<Data, Context> extends ListRootProps {\r\n",
        "export declare interface VirtuosoProps<Data, Context> extends ListRootProps {\r\n    /** Return false to let an external scroll owner handle upward resizes. */\r\n    shouldCompensateUpwardResize?: () => boolean;\r\n"
      ]
    ],
    "previous": []
  }
};
const digest = source => createHash('sha256').update(source).digest('hex');

export function patchReactVirtuoso(directory, check = false) {
  const metadata = JSON.parse(readFileSync(resolve(directory, 'package.json'), 'utf8'));
  if (metadata.name !== 'react-virtuoso' || metadata.version !== '4.18.3') {
    throw new Error('Chat scroll repair requires react-virtuoso 4.18.3. Review the scroll regressions before upgrading.');
  }
  const pending = Object.entries(patches).flatMap(([name, patch]) => {
    const path = resolve(directory, 'dist', name), source = readFileSync(path, 'utf8');
    if (digest(source) === patch.repaired) return [];
    if (digest(source) !== patch.original && !patch.previous.includes(digest(source))) throw new Error('Unexpected react-virtuoso bytes: ' + name);
    if (check) throw new Error('Chat scroll repair is missing. Run npm run postinstall.');
    const result = patch.changes.reduce((text, [from, to]) => {
      if (text.includes(to)) return text;
      const before = Array.isArray(from) ? from.find(candidate => text.includes(candidate)) : from;
      return before === undefined ? text : text.replace(before, to);
    }, source);
    if (digest(result) !== patch.repaired) throw new Error('Chat scroll repair mismatch: ' + name);
    return [{ path, result }];
  });
  for (const { path, result } of pending) writeFileSync(path, result);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  patchReactVirtuoso(resolve(import.meta.dirname, '../node_modules/react-virtuoso'), process.argv.includes('--check'));
}
