import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';

import {
  BRAND_COLOR,
  BRAND_NAME,
  BRAND_RIGHT,
  BRAND_SEPARATOR,
  BRAND_TOP,
  BRAND_VERSION,
  formatBrand,
  formatBrandLine,
  resolveBrandLine,
  resolveBrandSize,
} from '../app/brand.js';
import { createBrandBar } from '../app/brand-bar.js';
import {
  RAM_LABEL,
  createRamGauge,
  formatBytes,
  formatRamStat,
  readRss,
} from '../utils/resource-stats.js';
import { withTui, visible, plainText } from './support/tui-harness.js';

/**
 * The brand line (`docs/interface/brand-line`): `MONCHO (v x.y.z)`, right-aligned on
 * the very first row of the screen, with the conversation displaced one row below it.
 *
 * This is what replaced the attempt to paint `moncho.png` as an image: a character
 * cell carries one colour and no alpha, so a raster logo cannot be composited into
 * the conversation, and the half-block fallback degenerated into a glyph mosaic. The
 * pure formatter and the fit rule are proved here without a screen; the last two
 * cases drive the real TUI.
 *
 * The row's **one line** carries the live RAM reading (`utils/resource-stats.js`),
 * composed into it as `RAM 52M - MONCHO (v 0.45.0)`. It is the agent's own resident
 * set, not the machine's: the container is started with no `--memory` limit, so
 * `os.totalmem()` would report the host's memory under the agent's name. Its cases live
 * here rather than in a suite of their own because the reading is part of this row, and
 * the row's fit rule is what decides whether the number is on screen at all.
 */

test('formatBrand() names the program and the version the manifest declares', () => {
  assert.equal(BRAND_NAME, 'MONCHO');
  assert.match(BRAND_VERSION, /^\d+\.\d+\.\d+/, 'the version comes from package.json');
  assert.equal(formatBrand(), `MONCHO (v ${BRAND_VERSION})`);
  assert.equal(formatBrand('2.5.1'), 'MONCHO (v 2.5.1)');

  // A blank or missing version never paints `MONCHO (v )`: the declared one wins.
  assert.equal(formatBrand(''), `MONCHO (v ${BRAND_VERSION})`);
  assert.equal(formatBrand('   '), `MONCHO (v ${BRAND_VERSION})`);
  assert.equal(formatBrand(null), `MONCHO (v ${BRAND_VERSION})`);
  assert.equal(formatBrand(undefined), `MONCHO (v ${BRAND_VERSION})`);
  assert.equal(formatBrand(' 3.0.0 '), 'MONCHO (v 3.0.0)');
});

test('resolveBrandSize() holds one row, and hides the line that cannot fit whole', () => {
  const line = formatBrand();

  // Roomy: exactly one row, as wide as the line itself.
  const size = resolveBrandSize({ width: 76, height: 17, line });
  assert.deepEqual(size, { cols: line.length, rows: 1 });

  // It is a mark, not prose: a region one column too narrow hides it rather than
  // wrapping or clipping it -- and a hidden line displaces no row at all.
  assert.equal(resolveBrandSize({ width: line.length, height: 1, line })?.cols, line.length);
  assert.equal(resolveBrandSize({ width: line.length - 1, height: 17, line }), null);
  assert.equal(resolveBrandSize({ width: 200, height: 0, line }), null, 'no rows on screen');
  assert.equal(resolveBrandSize({ width: 200, height: 17, line: '' }), null, 'nothing to draw');
  assert.equal(resolveBrandSize({}), null);
  assert.equal(resolveBrandSize({ width: Number.NaN, height: -5, line }), null);

  // A wider window never changes the height: the mark is one row, always.
  for (const width of [line.length, 40, 120, 400]) {
    assert.equal(resolveBrandSize({ width, height: 50, line }).rows, 1);
  }
});

test('createBrandBar() paints one row, displaces it, and gives it back', () => {
  const bands = [];
  const bar = createBrandBar({
    region: () => ({ width: 200, height: 40 }),
    reserve: (n) => bands.push(n),
  });

  assert.equal(bar.line, formatBrand());
  assert.equal(bar.color, BRAND_COLOR);
  assert.deepEqual(bar.size, { cols: formatBrand().length, rows: 1 });
  assert.equal(bar.visible, 1);
  assert.equal(bar.band, 1, 'one row is taken from the top for the mark');
  assert.equal(bands.at(-1), 1);
  assert.equal(bar.widget, null, 'no screen, no widget: still a working model');

  // Repainting is idempotent: the displacement does not creep.
  bar.paint();
  assert.equal(bar.band, 1);
  assert.equal(bands.at(-1), 1);

  // A region too narrow hides the mark *and* puts the conversation back at the top.
  const narrow = createBrandBar({
    line: formatBrand(),
    region: () => ({ width: 3, height: 40 }),
    reserve: (n) => bands.push(n),
  });
  assert.equal(narrow.size, null);
  assert.equal(narrow.visible, 0);
  assert.equal(narrow.band, 0);
  assert.equal(bands.at(-1), 0, 'the row goes back to the conversation');

  bar.close();
  assert.equal(bar.band, 0);
  assert.equal(bands.at(-1), 0);
  assert.equal(bar.visible, 0);
});

test('a pty puts the brand line on row 0 and starts the conversation below it', async () => {
  await withTui(async (tui, { painted, output }) => {
    const size = tui.brandSize;
    assert.ok(size, 'the screen has room for the mark');
    assert.equal(size.rows, 1, 'the mark is one row tall');
    assert.equal(tui.brandLine, formatBrand());
    assert.match(tui.brandLine, /^MONCHO \(v \d+\.\d+\.\d+\)$/);

    // The very first row of the screen, and the conversation displaced below it.
    assert.equal(BRAND_TOP, 0);
    assert.equal(tui.brandBar.widget.lpos.yi, 0, 'row 0: the first line of the screen');
    assert.equal(tui.transcript.top, 1, 'the conversation edge is one line below');
    assert.equal(tui.transcript.lpos.yi, 1, 'its border is the row after the mark');
    assert.equal(tui.brandBar.band, 1);

    // Right-aligned against the same edge the status meter ends on.
    assert.equal(tui.brandBar.widget.lpos.xl, output.columns - BRAND_RIGHT);

    // The whole line is on screen -- the version is not clipped -- and the first
    // conversation line lands below the mark's row.
    tui.log('first line of the conversation');
    await new Promise((resolve) => setImmediate(resolve));
    const frame = plainText(painted());
    assert.match(frame, /MONCHO \(v \d+\.\d+\.\d+\)/, 'the version survives the cell width');
    assert.match(visible(tui), /first line of the conversation/);
  });
});

test('the brand line follows a resize and is hidden when the window cannot hold it', async () => {
  await withTui(async (tui, { output }) => {
    assert.ok(tui.brandSize);
    assert.equal(tui.transcript.top, 1);

    // A narrower window than the line: the mark is hidden and the row goes back.
    output.columns = 8;
    output.rows = 24;
    output.emit('resize');
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(tui.brandSize, null, 'eight columns cannot hold the line');
    assert.equal(tui.brandBar.band, 0);
    assert.equal(tui.transcript.top, 0, 'the conversation gets the top edge back');
    assert.equal(tui.brandBar.widget.hidden, true);

    // Back to a roomy window: it returns, still one row, conversation below it.
    output.columns = 80;
    output.rows = 24;
    output.emit('resize');
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(tui.brandSize);
    assert.equal(tui.brandSize.rows, 1);
    assert.equal(tui.transcript.top, 1);
    assert.equal(tui.brandBar.widget.hidden, false);
    assert.equal(tui.brandBar.widget.lpos.xl, 80 - BRAND_RIGHT);
  });
});

test('formatBytes() reads a byte count as the one short label the row can hold', () => {
  assert.equal(formatBytes(52 * 1048576), '52M');
  assert.equal(formatBytes(512 * 1024), '512K');
  assert.equal(formatBytes(1.5 * 1073741824), '1.5G');

  // Junk and non-positive input read as a zero rather than as `NaNM` or a negative
  // size: the row is display only, so the worst case must still be a readable label.
  for (const junk of [0, -1, Number.NaN, null, undefined, 'abc', {}]) {
    assert.equal(formatBytes(junk), '0M', `${JSON.stringify(junk)} reads as zero`);
  }

  // Sub-mebibyte readings round to whole kilobytes, so a small footprint is not `0M`.
  assert.equal(formatBytes(20 * 1024), '20K');
  assert.equal(formatBytes(1), '0K');
});

test('formatRamStat() labels the reading, and the reader answers with the process rss', () => {
  assert.equal(RAM_LABEL, 'RAM');
  assert.equal(formatRamStat(52 * 1048576), 'RAM 52M');
  assert.equal(formatRamStat(0), 'RAM 0M');

  // The reading is this process's resident set -- never the machine's. The container is
  // started with no `--memory` limit, so `os.totalmem()` would report the *host* under
  // the agent's name; `process.memoryUsage().rss` is the one honest answer available.
  //
  // The reading is asserted as a *contract* rather than against a second sample: rss
  // moves between any two calls (the GC and the allocator see to that), so comparing
  // two live readings would be a flake, not a proof. What has to hold is that the
  // reader answers with the process's own resident set, in a range only the agent fits.
  const rss = readRss();
  assert.ok(Number.isFinite(rss) && rss > 0, 'a running process has a resident set');
  assert.ok(rss < 4 * 1073741824, 'and it is the agent, not the whole machine');
  assert.match(formatRamStat(rss), /^RAM \d+(K|M|G)$/);

  // The honest-scope check, stated as the difference it is: the machine reading and the
  // process reading are not the same number, which is why the row must not use `os`.
  assert.notEqual(readRss(), os.totalmem(), 'the agent is not the machine');
});

test('resolveBrandLine() composes the reading and the mark, and gives the mark priority', () => {
  const mark = formatBrand();
  const stat = 'RAM 52M';
  const full = `${stat}${BRAND_SEPARATOR}${mark}`;

  // Roomy: one line carrying both, measured as the whole string.
  const roomy = resolveBrandLine({ width: 80, height: 24, stat });
  assert.equal(roomy.text, full);
  assert.equal(roomy.cols, full.length);
  assert.equal(roomy.rows, 1);
  assert.equal(roomy.stat, true);

  // Exactly enough room for both: still both.
  assert.equal(resolveBrandLine({ width: full.length, height: 24, stat }).text, full);

  // One column short: the reading yields and the mark stays, because the version is the
  // one thing the row exists to state.
  const markOnly = resolveBrandLine({ width: full.length - 1, height: 24, stat });
  assert.equal(markOnly.text, mark, 'the version survives, the number goes');
  assert.equal(markOnly.stat, false);

  // Exactly enough for the mark alone.
  assert.equal(resolveBrandLine({ width: mark.length, height: 24, stat }).text, mark);

  // Not even the mark: the row goes back to the conversation rather than being clipped.
  assert.equal(resolveBrandLine({ width: mark.length - 1, height: 24, stat }), null);
  assert.equal(resolveBrandLine({ width: 200, height: 0, stat }), null, 'no rows on screen');

  // No reading at all: the mark alone, and the separator never appears on its own.
  for (const empty of ['', '   ', null, undefined]) {
    const line = resolveBrandLine({ width: 80, height: 24, stat: empty });
    assert.equal(line.text, mark);
    assert.equal(line.stat, false);
  }
  assert.doesNotMatch(resolveBrandLine({ width: 80, height: 24, stat: '' }).text, / - /);
});

test('formatBrandLine() prefixes the reading, and never a separator between a fact and nothing', () => {
  const mark = formatBrand();
  assert.equal(formatBrandLine({ stat: 'RAM 52M' }), `RAM 52M${BRAND_SEPARATOR}${mark}`);
  assert.equal(formatBrandLine({ stat: 'RAM 52M', version: '9.9.9' }), 'RAM 52M - MONCHO (v 9.9.9)');

  // A blank or missing reading is the mark alone: ` - MONCHO (v x)` would be a separator
  // with nothing on its left.
  for (const empty of ['', '   ', null, undefined]) {
    assert.equal(formatBrandLine({ stat: empty }), mark, `${JSON.stringify(empty)} is no reading`);
  }
  assert.equal(BRAND_SEPARATOR, ' - ');
});

test('createBrandBar() paints one row carrying the reading and the mark together', () => {
  const stat = 'RAM 52M';
  const mark = formatBrand();
  const bar = createBrandBar({
    region: () => ({ width: 200, height: 40 }),
    reserve: () => {},
    stat,
  });

  // The full line is resolved from the model alone: `paintedLine` is the composition the
  // row carries, and it is the same string whether or not a widget exists to hold it.
  assert.equal(bar.widget, null, 'no screen, no widget: still a working model');
  assert.equal(bar.statWidget, undefined, 'there is no second box to collide with');
  assert.equal(bar.paintedLine, `${stat} - ${mark}`);
  assert.equal(bar.stat, stat, 'and the reading is part of that one line');

  // The gauge drives the row through setStat(), and the bar never reads the number itself.
  bar.setStat('RAM 99M');
  assert.equal(bar.stat, 'RAM 99M');
  bar.setStat('');
  assert.equal(bar.stat, '', 'an empty reading leaves the mark alone');
  assert.equal(bar.paintedLine, mark, 'so the row is the mark, with no separator');

  // A region that cannot hold even the mark paints nothing, so the row goes back whole.
  const narrow = createBrandBar({
    region: () => ({ width: 3, height: 40 }),
    reserve: () => {},
    stat,
  });
  assert.equal(narrow.size, null);
  assert.equal(narrow.stat, '', 'no mark, no reading');
  assert.equal(narrow.paintedLine, '', 'and nothing on the row at all');

  // A window that holds the mark but not the reading keeps the version and drops the
  // number: the mark has priority.
  const tight = createBrandBar({
    region: () => ({ width: mark.length + 2, height: 40 }),
    reserve: () => {},
    stat,
  });
  assert.ok(tight.size, 'the mark still fits');
  assert.equal(tight.stat, '', 'the reading is what yields');

  bar.close();
});

test('createRamGauge() samples on its own slow tick, and stops when nothing listens', () => {
  let reads = 0;
  const timers = [];
  const gauge = createRamGauge({
    read: () => {
      reads += 1;
      return 52 * 1048576;
    },
    arm: (fn) => {
      timers.push(fn);
      return { unref: () => {} };
    },
    disarm: () => {},
  });

  assert.equal(gauge.isTicking(), false, 'no listener, no timer');
  assert.equal(reads, 0, 'and nothing read on its own');

  const seen = [];
  const stop = gauge.subscribe((sample) => seen.push(sample));

  // The first sample is delivered immediately, so the row has a number on the first
  // frame rather than appearing a tick later.
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], { bytes: 52 * 1048576, text: 'RAM 52M' });
  assert.equal(gauge.isTicking(), true);
  assert.equal(timers.length, 1, 'exactly one timer, however many listeners');

  // A second listener does not arm a second timer, and both hear the same tick.
  const other = [];
  const stopOther = gauge.subscribe((sample) => other.push(sample));
  assert.equal(timers.length, 1);
  assert.equal(seen.length, 2);
  assert.equal(other.length, 1);

  timers[0]();
  assert.equal(seen.length, 3, 'the tick reaches every listener');
  assert.equal(other.length, 2);

  // Unsubscribing the last listener disarms the timer: a live read-out must never be
  // the thing that keeps the process alive.
  stop();
  stopOther();
  assert.equal(gauge.isTicking(), false);

  // A reader that throws says zero instead of taking the screen down, and a listener
  // that throws never costs the other listeners their sample.
  const broken = createRamGauge({
    read: () => {
      throw new Error('no reader');
    },
    arm: () => ({ unref: () => {} }),
    disarm: () => {},
  });
  const heard = [];
  broken.subscribe(() => {
    throw new Error('broken row');
  });
  const stopBroken = broken.subscribe((sample) => heard.push(sample));
  assert.deepEqual(heard, [{ bytes: 0, text: 'RAM 0M' }], 'a failing reader reads as zero');
  stopBroken();
  broken.close();
  gauge.close();
});

test('a pty puts the RAM reading on row 0, in the same line as the mark', async () => {
  await withTui(async (tui, { output }) => {
    assert.ok(tui.brandSize, 'the screen has room for the mark');

    // One widget on the row, and one string in it: the reading and the mark together.
    // There is no second box, which is the whole point -- two boxes on one row are two
    // positioned updates and the mark's repaint took the left slot's cells with it.
    assert.match(tui.ramStat, /^RAM \d+(K|M|G)$/, 'the live reading is on row 0');
    assert.match(tui.brandPaintedLine, /^RAM \d+(K|M|G) - MONCHO \(v \d+\.\d+\.\d+\)$/);
    assert.equal(tui.brandBar.widget.lpos.yi, 0, 'row 0: the first line of the screen');
    assert.equal(tui.brandBar.widget.lpos.xl, output.columns - BRAND_RIGHT, 'right-aligned as before');
    assert.equal(tui.brandBar.statWidget, undefined, 'and there is no second box to collide with');

    // Row 0 as blessed laid it out: the reading is left of the mark, both whole.
    const row0 = tui.screen.lines[0].map((cell) => (cell ? cell[1] : ' ')).join('');
    assert.match(row0, /RAM \d+(K|M|G) - MONCHO \(v \d+\.\d+\.\d+\)/, 'the reading is not clipped away');
    assert.match(row0, /MONCHO \(v \d+\.\d+\.\d+\)/, 'and the version survives the cell width');

    // A window too narrow for the whole line keeps the mark and drops the number -- the
    // version is never the thing that goes.
    output.columns = formatBrand().length + 2;
    output.rows = 24;
    output.emit('resize');
    await new Promise((resolve) => setImmediate(resolve));

    assert.ok(tui.brandSize, 'the mark still fits');
    assert.equal(tui.ramStat, '', 'and the reading yielded to it');
    assert.equal(tui.brandPaintedLine, formatBrand(), 'the row is the mark alone');
    assert.equal(tui.brandBar.widget.hidden, false);

    // Back to a roomy window: the reading returns with the room.
    output.columns = 80;
    output.emit('resize');
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(tui.ramStat, /^RAM \d+(K|M|G)$/);
    assert.match(tui.brandPaintedLine, / - MONCHO \(v \d+\.\d+\.\d+\)$/);
  });
});