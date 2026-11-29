import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

export async function verifyHistoryScroll(page, fixtureUrl, output) {
  const scroller = page.getByTestId('virtuoso-scroller');
  const report = { navigation: [], wheel: [] };
  const failures = [];
  const open = async () => {
    await page.goto(`${fixtureUrl}?seed=history`);
    await page.waitForFunction(() => {
      const snapshot = window.audit?.snapshot();
      const previous = window.historyBottom;
      const aligned = snapshot?.gap <= 1 && snapshot.follow === true;
      const stable = aligned && previous?.top === snapshot.top && previous?.height === snapshot.height;
      window.historyBottom = { ...snapshot, frames: stable ? previous.frames + 1 : 0 };
      return window.historyBottom.frames >= 16;
    });
  };
  const findButton = async id => {
    const railList = page.locator('[data-query-index]').first().locator('../..');
    const index = Array.from({ length: id }, (_, i) => i).filter(i => i % 20 !== 1).length;
    await railList.evaluate((list, index) => {
      const rowHeight = list.querySelector('button').getBoundingClientRect().height;
      list.scrollTop = index * rowHeight - list.clientHeight / 2;
    }, index);
    return page.getByRole('button', { name: `Short user message ${id}`, exact: true });
  };
  const measureRow = id => scroller.evaluate((el, id) => {
    const row = el.querySelector(`[data-chat-search-scope][data-message-id="${id}"]`);
    return row ? row.getBoundingClientRect().top - el.getBoundingClientRect().top : null;
  }, id);
  const openRail = async () => {
    const rail = page.locator('[data-query-index]').first().locator('../../..');
    const box = await rail.boundingBox();
    await page.mouse.move(box.x + box.width - 5, box.y + box.height / 2);
    await page.locator('[aria-hidden="false"]', { has: page.locator('[data-query-index]') }).waitFor({ state: 'visible' });
  };
  const verifyPlacement = async (messageId, action) => {
    const selector = `[data-chat-search-scope][data-message-id="${messageId}"]`;
    const reached = await page.waitForFunction(selector => {
      const el = window.audit.ctrl.scrollerRef.current;
      const row = el.querySelector(selector);
      const aligned = row && Math.abs(row.getBoundingClientRect().top - el.getBoundingClientRect().top) <= 2;
      const previous = window.historyAlignment?.selector === selector ? window.historyAlignment.frames : 0;
      window.historyAlignment = { selector, frames: aligned ? previous + 1 : 0 };
      return window.historyAlignment.frames >= 12;
    }, selector, { timeout: 1600 }).then(() => true, () => false);
    // Check a burst of painted frames after arrival for a competing correction.
    const offsets = await scroller.evaluate(async (el, selector) => {
      const frames = [];
      for (let i = 0; i < 12; i++) {
        await new Promise(requestAnimationFrame);
        const row = el.querySelector(selector);
        frames.push(row ? row.getBoundingClientRect().top - el.getBoundingClientRect().top : null);
      }
      return frames;
    }, selector);
    report.navigation.push({ messageId, action, reached, offsets });
    if (!reached || offsets.some(offset => offset === null || Math.abs(offset) > 2)) failures.push(`${action}: query ${messageId} did not stay aligned`);
  };
  const startMotionTrace = () => scroller.evaluate(el => {
    if (!window.historyMotion) {
      const scrollTo = el.scrollTo.bind(el);
      el.scrollTo = options => {
        window.historyMotion.commands.push({ ...options, from: el.scrollTop, at: performance.now() });
        scrollTo(options);
      };
      const scrollBy = el.scrollBy.bind(el);
      el.scrollBy = options => {
        window.historyMotion.relative.push({ ...options, from: el.scrollTop });
        scrollBy(options);
      };
      el.addEventListener('wheel', event => window.historyMotion.inputs.push({ delta: event.deltaY, top: el.scrollTop }), { capture: true });
      el.addEventListener('scroll', () => window.historyMotion.positions.push(el.scrollTop));
    }
    window.historyMotion = { commands: [], relative: [], inputs: [], positions: [] };
  });
  const readMotionTrace = () => page.evaluate(() => window.historyMotion);
  const startNearJump = async (from, to) => {
    const start = await page.evaluate(() => window.audit.snapshot().top);
    const offset = await measureRow(to);
    assert.ok(offset !== null && Math.abs(offset) > 80 && Math.abs(offset) < 600,
      `expected ${to} to be mounted within one viewport of ${from}, got ${offset}`);
    await startMotionTrace();
    await page.evaluate(id => window.audit.ctrl.scrollToQuery(id), to);
    await page.waitForFunction(({ start, offset }) => {
      const progress = (window.audit.snapshot().top - start) * Math.sign(offset);
      return progress > 2 && progress < Math.abs(offset) - 5;
    }, { start, offset }, { timeout: 1000 });
  };

  await open();
  await openRail();
  for (const id of [70, 240, 10, 280, 130, 5, 52, 200, 25]) {
    const button = await findButton(id);
    await button.click();
    await verifyPlacement(`h${id}`, 'clicked history node');
  }

  await open();
  await openRail();
  const withOlderPage = await findButton(10);
  await withOlderPage.evaluate(button => {
    window.addEventListener('click', event => {
      if (button.contains(event.target)) window.audit.prependOlder();
    }, { once: true });
  });
  await withOlderPage.click();
  await verifyPlacement('h10', 'clicked while an older page was adopted');
  await page.waitForFunction(() => window.audit.seed.length === 381);

  await open();
  await page.evaluate(async () => {
    window.audit.ctrl.scrollToQuery('h70');
    await new Promise(requestAnimationFrame);
    window.audit.ctrl.scrollToQuery('h240');
  });
  await verifyPlacement('h240', 'newer request superseded a pending measurement');

  await open();
  assert.equal(await measureRow('h250'), null, 'distant test row should start unmounted');
  await startMotionTrace();
  await page.evaluate(() => window.audit.ctrl.scrollToQuery('h250'));
  await verifyPlacement('h250', 'distant node with no animation');
  report.distantMotion = await readMotionTrace();
  assert.equal(report.distantMotion.commands[0]?.behavior, 'auto');

  await openRail();
  const nearby = await findButton(254);
  await startMotionTrace();
  await nearby.click();
  await verifyPlacement('h254', 'nearby node with animation');
  report.nearbyMotion = await readMotionTrace();
  const motionStart = report.nearbyMotion.commands[0]?.from;
  const motionEnd = report.nearbyMotion.positions.at(-1);
  assert.ok(report.nearbyMotion.commands.every(command => command.behavior === 'auto') &&
    report.nearbyMotion.positions.some(top => motionStart + 2 < top && top < motionEnd - 5),
    'nearby click did not produce an intermediate position');

  await startNearJump('h254', 'h250');
  await page.evaluate(() => window.audit.ctrl.scrollToQuery('h70'));
  await verifyPlacement('h70', 'distant node superseded a nearby animation');

  await page.evaluate(() => window.audit.ctrl.scrollToQuery('h250'));
  await verifyPlacement('h250', 'start of wheel takeover case');
  const chatBox = await scroller.boundingBox();
  await page.mouse.move(chatBox.x + chatBox.width / 3, chatBox.y + chatBox.height / 2);
  await startNearJump('h250', 'h254');
  const wheelFrom = await page.evaluate(() => window.audit.snapshot().top);
  await page.mouse.wheel(0, -120);
  const movedUp = await page.waitForFunction(top => window.audit.snapshot().top < top - 10, wheelFrom, { timeout: 500 })
    .then(() => true, () => false);
  const afterInput = await page.evaluate(() => ({
    top: window.audit.snapshot().top,
    commandCount: window.historyMotion.commands.length,
  }));
  // Observe past the virtualizer's old completion window so a late replay
  // cannot masquerade as a successful interruption.
  await page.waitForTimeout(1250);
  report.wheelTakeover = { from: wheelFrom, afterInput, final: await page.evaluate(() => window.audit.snapshot()), ...await readMotionTrace() };
  if (!movedUp || report.wheelTakeover.final.top > afterInput.top + 2 || report.wheelTakeover.final.follow !== false ||
      report.wheelTakeover.commands.length !== afterInput.commandCount) failures.push('wheel takeover was overwritten by the previous nearby jump');

  await page.evaluate(() => window.audit.ctrl.scrollToQuery('h250'));
  await verifyPlacement('h250', 'start of append and suspension cases');
  await startMotionTrace();
  const appendedAt = await page.evaluate(async () => {
    window.audit.ctrl.scrollToQuery('h254');
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    window.audit.appendHistory();
    return performance.now();
  });
  await page.waitForFunction(() => window.audit.seed.length === 302);
  await verifyPlacement('h254', 'an unrelated appended message leaves the nearby animation running');
  report.appendMotion = { appendedAt, ...await readMotionTrace() };
  const appendEnd = report.appendMotion.positions.at(-1);
  if (!report.appendMotion.commands.some(command => command.at > appendedAt + 35 && command.top < appendEnd - 5)) {
    failures.push('adding a new tail message prematurely snapped the nearby animation');
  }

  await startNearJump('h254', 'h250');
  await page.evaluate(() => window.audit.setActive(false));
  const viewport = page.locator('[data-viewport-phase]');
  await page.waitForFunction(() => document.querySelector('[data-viewport-phase]').dataset.viewportPhase !== 'renderable');
  await viewport.evaluate(el => { el.parentElement.style.width = '760px'; });
  await page.evaluate(() => window.audit.setActive(true));
  await verifyPlacement('h254', 'tab suspension restores the last trusted reading position');

  await open();
  // Production wheel input on an untouched range, not a jump to warmed rows.
  const box = await scroller.boundingBox();
  await page.mouse.move(box.x + box.width / 3, box.y + box.height / 2);
  await startMotionTrace();
  for (let i = 0; i < 110; i++) {
    const before = await page.evaluate(() => window.audit.snapshot());
    await page.mouse.wheel(0, -40);
    await page.waitForFunction(top => window.audit.snapshot().top !== top, before.top);
    // Wait for the measurement/compensation commit, then compare the same DOM
    // message across input. scrollTop by itself misses estimate corrections.
    await page.evaluate(async () => {
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
    const afterY = await measureRow(before.anchor);
    report.wheel.push({ before, afterY });
    if (afterY === null) failures.push(`wheel ${i} could not measure the same message ${before.anchor}`);
    else if (afterY < before.anchorY - 2) failures.push(`wheel ${i} moved ${before.anchor} backwards by ${before.anchorY - afterY}px`);
  }
  const initial = report.wheel[0].before;
  const final = await page.evaluate(() => window.audit.snapshot());
  report.wheelFinal = final;
  report.wheelScrollWrites = (await readMotionTrace()).relative;
  assert.ok(initial.top - final.top > 2500, 'wheel did not traverse the unmeasured history');
  assert.ok(Math.abs(initial.height - final.height) > 200, 'wheel did not exercise a material height-estimate correction');
  await writeFile(resolve(output, 'history-scroll.json'), JSON.stringify(report, null, 2));
  assert.ok(report.wheelScrollWrites.every(write => write.top || write.left), 'idle wheel initiated a zero-distance DOM scroll');
  assert.deepEqual(failures, [], `History navigation/scroll regression. Evidence: ${output}`);
  console.log(`History scroll: ${report.navigation.length} stable node jumps and ${report.wheel.length} upward wheel actions passed. Evidence: ${output}`);
}
