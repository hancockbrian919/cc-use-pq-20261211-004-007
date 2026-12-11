import assert from 'node:assert/strict';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { build } from './build.js';
import { handset, launch, measurements } from './browser.js';
import { gateway } from '../station/gateway.js';
import { Ledger } from '../station/ledger.js';
import { seed } from '../station/sample.js';

async function section(page, title, heading) {
  await page.getByRole('button', { name: title, exact: true }).click();
  await page.getByRole('heading', { name: heading, exact: true }).waitFor();
}

async function operation(page, title, fields, summary) {
  const form = page.locator('form').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
  for (const [name, value] of Object.entries(fields)) {
    const control = form.locator('[name="' + name + '"]');
    if (await control.evaluate(element => element.tagName === 'SELECT')) await control.selectOption(value);
    else await control.fill(value);
  }
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/commands') && response.status() === 201),
    form.getByRole('button', { name: title, exact: true }).click()
  ]);
  await page.locator('#workspace .meta').getByText(summary, { exact: false }).waitFor();
  await page.locator('#workspace .tablist button[aria-pressed="true"]').waitFor({ state: 'detached' });
}

function direct(ledger, parcel, action, data, role = 'ramp', request) {
  return ledger.execute({
    request, parcel, version: ledger.detail(parcel).version, role, action, data
  });
}

function clearParcel(ledger, id) {
  const parcel = ledger.detail(id);
  const method = parcel.items.some(item => item.handling === 'controlled') ? 'manual' : 'xray';
  const counts = parcel.items.map(item => ({ id: item.id, units: item.units }));
  direct(ledger, id, 'scan', { seal: parcel.seal, grams: 2100, counts }, 'warehouse', 'ACC-SCAN-' + id);
  for (const item of parcel.items) {
    direct(ledger, id, 'decide', { id: item.id, outcome: 'pass', reason: '验收查验 ' + item.id },
      'customs', 'ACC-DECIDE-' + id + '-' + item.id);
  }
  direct(ledger, id, 'inspect', { method, outcome: 'pass', reason: '验收安检' },
    'security', 'ACC-INSPECT-' + id);
}

async function groupFlow(page, ledger) {
  // Three cleared members and one still at the inspection seat, booked together.
  clearParcel(ledger, 'BOX-010');
  clearParcel(ledger, 'BOX-011');
  clearParcel(ledger, 'BOX-012');
  await page.getByRole('button', { name: '团组订舱', exact: true }).click();
  await page.getByRole('heading', { name: '团组订舱', exact: true }).waitFor();
  const ready = await measurements(page, 'group-panel-ready');
  const form = page.locator('form').filter({ has: page.getByRole('heading', { name: '锁入团组订舱' }) });
  await form.locator('[name="group"]').fill('GRP-ACC-1');
  await form.locator('[name="deadline"]').fill('2026-12-11T06:00:00.000Z');
  await form.locator('[name="members"]').fill('BOX-010 BOX-011 BOX-012 BOX-013');
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/commands') && response.status() === 201),
    form.getByRole('button', { name: '锁定订舱', exact: true }).click()
  ]);
  await page.getByText('GRP-ACC-1 · 承诺有效').waitFor();
  const locked = ledger.flights().find(flight => flight.id === 'ZX-610');
  assert.ok(locked.reserved >= 4, 'promise seats must be reserved');

  // First subset wave: the three cleared members. The uncleared BOX-013 stays promised.
  const card = page.locator('.gc', { hasText: 'GRP-ACC-1' });
  await card.locator('[name="pick-BOX-010"]').check();
  await card.locator('[name="pick-BOX-011"]').check();
  await card.locator('[name="pick-BOX-012"]').check();
  await card.locator('[name="receipt-BOX-010"]').fill('RCPT-G10');
  await card.locator('[name="receipt-BOX-011"]').fill('RCPT-G11');
  await card.locator('[name="receipt-BOX-012"]').fill('RCPT-G12');
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/commands') && response.status() === 201),
    card.getByRole('button', { name: '确认交接', exact: true }).click()
  ]);
  await page.getByText('冻结 3 回执').waitFor();
  for (const receipt of ['RCPT-G10', 'RCPT-G11', 'RCPT-G12']) {
    assert.equal(ledger.receipt(receipt).group, 'GRP-ACC-1');
  }
  assert.equal(ledger.detail('BOX-013').stage, 'allocated');

  // Deadline passes: the undelivered member's share returns to the pool.
  const flightBefore = ledger.flights().find(flight => flight.id === 'ZX-610');
  ledger.clock = () => new Date('2026-12-11T06:30:00.000Z');
  assert.equal(ledger.groupDetail('GRP-ACC-1').stage, 'expired');
  assert.equal(ledger.detail('BOX-013').stage, 'open');
  const flightAfter = ledger.flights().find(flight => flight.id === 'ZX-610');
  assert.equal(flightAfter.grams, flightBefore.grams - 2100);
  assert.equal(flightAfter.handedOver, flightBefore.handedOver);

  // External loose cargo backfills the returned capacity through the normal queue.
  clearParcel(ledger, 'BOX-014');
  direct(ledger, 'BOX-014', 'allocate', { flight: 'ZX-610' }, 'ramp', 'ACC-ALLOC-BOX-014');
  assert.equal(ledger.detail('BOX-014').stage, 'allocated');
  const flightBackfilled = ledger.flights().find(flight => flight.id === 'ZX-610');
  assert.equal(flightBackfilled.grams, flightBefore.grams);
  return ready;
}

// The group scenario is measured in its own clean session: the 17 KiB budget
// covers the entry script plus the lazy group chunk, not every panel a long
// shared session happens to have opened first.
async function runGroup(browser, origin, ledger, mode) {
  const { context, page } = await handset(browser, origin);
  try {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin + '/' + mode + '/');
    await page.getByRole('button', { name: 'BOX-001', exact: true }).waitFor();
    const groupReady = await groupFlow(page, ledger);
    // No horizontal overflow on the narrow handset, both at booking readiness
    // and after subset handoff, expiry refund and external backfill.
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true,
      'group booking must not overflow the narrow viewport');
    const groupComplete = await measurements(page, 'group-flow-complete');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true,
      'group handoff must not overflow the narrow viewport');
    assert.ok(groupReady.cls <= 0.05, 'group booking layout must stay stable');
    assert.ok(groupComplete.cls <= 0.05, 'group handoff and refund must not shift layout');
    assert.deepEqual(errors, []);
    return { groupReady, groupComplete };
  } finally {
    await context.close();
  }
}

async function run(browser, mode, server, ledger) {
  const origin = 'http://127.0.0.1:' + server.address().port;
  const { context, page } = await handset(browser, origin);
  try {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin + '/' + mode + '/');
    await page.getByRole('button', { name: 'BOX-001', exact: true }).waitFor();
    const initial = await measurements(page, 'queue-selectable');
    assert.equal(initial.api.requests, 1);
    assert.ok(initial.api.bytes <= 3800);
    assert.deepEqual(initial.resources.filter(resource => resource.path.startsWith('/api/')).map(r => r.path),
      ['/api/queue']);
    assert.equal(initial.scripts.requests, 1);
    assert.ok(initial.scripts.bytes > 0);

      await page.getByRole('button', { name: 'BOX-001', exact: true }).click();
      await section(page, '仓内核对', '清单和封签');
      const warehouse = await measurements(page, 'warehouse-panel');
      const lookup = warehouse.resources.filter(resource => resource.path.startsWith('/api/')).map(r => r.path);
      assert.deepEqual(lookup, ['/api/queue', '/api/parcels/BOX-001']);
      if (mode === 'split') {
        assert.ok(warehouse.resources.some(resource => /\/warehouse-[\w-]+\.js$/.test(resource.path)));
        assert.ok(!warehouse.resources.some(resource => /\/(ramp|history|security|customs)-[\w-]+\.js$/.test(resource.path)));
      }

      await operation(page, '记录实扫', { grams: '2100', 'count-LIST-1': '2', 'count-LIST-2': '0' }, '实扫有差异');
      await section(page, '仓内核对', '清单和封签');
      assert.match(await page.locator('.danger').textContent(), /实扫差异/);
      await operation(page, '记录实扫', { grams: '2100', 'count-LIST-1': '2', 'count-LIST-2': '1' }, '待清单查验');
      await section(page, '清单查验', '逐份清单查验');
      await operation(page, '保存清单裁决', { id: 'LIST-1', reason: '查验到两件申报货物' }, '待清单查验');
      await section(page, '清单查验', '逐份清单查验');
      await operation(page, '保存清单裁决', { id: 'LIST-2', reason: '查验到一件申报货物' }, '待安检');
      await section(page, '航空安检', '整箱航空安检');
      await operation(page, '保存安检', { reason: '现场通道判图通过' }, '可预留');
      await section(page, '装载交接', '航班额度与装载');
      await page.getByText(/ZX-610 .*18000 g/).waitFor();
      await operation(page, '预留航班', { flight: 'ZX-610' }, '已预留');
      await section(page, '装载交接', '航班额度与装载');
      await operation(page, '确认交接', { receipt: 'RCPT-001' }, '已交接');
      await section(page, '装载交接', '已冻结的承运回执');
      const receipt = await page.locator('#workspace > .detail').innerText();
      assert.match(receipt, /RCPT-001/);
      assert.match(receipt, /查验到两件申报货物/);
      assert.match(receipt, /现场通道判图通过/);
      await section(page, '处理记录', '货箱操作历史');
      assert.match(await page.locator('#workspace > .detail').innerText(), /第 8 次变更 · 装载 · 交接/);
      const beforeEvidence = await measurements(page, 'handoff-and-history');
      assert.ok(!beforeEvidence.resources.some(resource => /history\/\d+$/.test(resource.path)));
      await page.getByRole('button', { name: '第 2 次变更 · 仓内 · 实扫' }).click();
      await page.getByRole('heading', { name: '第 2 次变更 · 仓内 · 实扫' }).waitFor();
      assert.match(await page.locator('#workspace .detail .detail').innerText(), /当时状态 实扫有差异/);
      await page.getByRole('button', { name: '航班交接单', exact: true }).click();
      await page.getByRole('heading', { name: '航班交接单' }).waitFor();
      const beforeReceipt = await measurements(page, 'manifest-selectable');
      assert.equal(beforeReceipt.resources.filter(resource => resource.path === '/api/receipts/RCPT-001').length, 1);
      await page.getByRole('button', { name: 'RCPT-001', exact: true }).click();
      await page.getByRole('heading', { name: '已冻结的承运回执' }).waitFor();
      const complete = await measurements(page, 'manifest-receipt');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.deepEqual(errors, []);
      return {
        initial, warehouse, complete,
        receipt, handoff: ledger.receipt('RCPT-001'),
        flights: ledger.flights()
      };
    } finally {
      await context.close();
    }
}

await build();
const browser = await launch();
async function modeStack(mode) {
  const ledger = new Ledger(':memory:', () => new Date('2026-12-11T04:00:00Z'));
  seed(ledger, 47);
  const server = gateway(ledger, resolve('dist'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    const base = await run(browser, mode, server, ledger);
    const group = await runGroup(browser, origin, ledger, mode);
    return {
      base, group,
      groupReceipts: ['RCPT-G10', 'RCPT-G11', 'RCPT-G12'].map(id => ledger.receipt(id)),
      groupDetail: ledger.groupDetail('GRP-ACC-1')
    };
  } finally {
    const closed = once(server, 'close');
    server.close();
    await closed;
    ledger.close();
  }
}
try {
  const splitStack = await modeStack('split');
  const singleStack = await modeStack('single');
  const split = splitStack.base;
  const single = singleStack.base;
  const splitGroup = splitStack.group;
  const singleGroup = singleStack.group;

  assert.ok(split.initial.scripts.bytes * 1.55 < single.initial.scripts.bytes);
  assert.ok(split.initial.scripts.bytes <= 12288, '首屏脚本解码体积不超 12 KiB');
  assert.ok(split.initial.api.bytes <= 4096, '首屏 /api/ 载荷不超 4 KiB');
  assert.ok(splitGroup.groupReady.scripts.bytes <= 17408, '团组面板累计脚本解码体积不超 17 KiB');
  assert.ok(splitGroup.groupReady.api.bytes <= 4096, '团组面板就绪 /api/ 载荷不超 4 KiB');
  assert.deepEqual(split.handoff, single.handoff);
  assert.deepEqual(splitStack.groupReceipts, singleStack.groupReceipts);
  assert.deepEqual(splitStack.groupDetail, singleStack.groupDetail);
  assert.deepEqual(split.flights, single.flights);
  assert.equal(split.receipt, single.receipt);
  const report = {
    chromium: browser.version(),
    identicalHandoff: true,
    profile: {
      split: [split.initial, split.warehouse, split.complete,
        splitGroup.groupReady, splitGroup.groupComplete],
      single: [single.initial, single.warehouse, single.complete,
        singleGroup.groupReady, singleGroup.groupComplete]
    }
  };
  console.log(JSON.stringify(report, null, 2));
} finally {
  await browser.close();
}
