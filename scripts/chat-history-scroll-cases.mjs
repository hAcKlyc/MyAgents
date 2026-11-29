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
  // Production wheel input on an untouched range, not a jump to warmed rows.
  const box = await scroller.boundingBox();
  await page.mouse.move(box.x + box.width / 3, box.y + box.height / 2);
  await scroller.evaluate(el => {
    window.wheelScrollWrites = [];
    const scrollBy = el.scrollBy.bind(el);
    el.scrollBy = location => {
      window.wheelScrollWrites.push(location);
      scrollBy(location);
    };
  });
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
  report.wheelScrollWrites = await page.evaluate(() => window.wheelScrollWrites);
  assert.ok(initial.top - final.top > 2500, 'wheel did not traverse the unmeasured history');
  assert.ok(Math.abs(initial.height - final.height) > 200, 'wheel did not exercise a material height-estimate correction');
  await writeFile(resolve(output, 'history-scroll.json'), JSON.stringify(report, null, 2));
  assert.ok(report.wheelScrollWrites.every(write => write.top || write.left), 'idle wheel initiated a zero-distance DOM scroll');
  assert.deepEqual(failures, [], `History navigation/scroll regression. Evidence: ${output}`);
  console.log(`History scroll: ${report.navigation.length} stable node jumps and ${report.wheel.length} upward wheel actions passed. Evidence: ${output}`);
}
