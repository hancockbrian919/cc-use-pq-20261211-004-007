import assert from 'node:assert/strict';
import { test } from 'node:test';
import { demoData } from '../station/sample.js';
import { fixture, refuses } from './workflow.js';

test('mixed declarations keep distinct clearance and handling attributes', context => {
  const { box, ledger } = fixture();
  context.after(() => ledger.close());
  const data = demoData();
  data.items.reverse();
  data.items[0].handling = 'controlled';
  const created = box('BOX-MIX', data);
  assert.equal(created.parcel.lines, 2);
  assert.equal(created.parcel.units, 3);
  assert.equal(created.parcel.waiting, 'scan');
  assert.deepEqual(created.parcel.regimeCounts, { rebate: 1, standard: 1 });
  assert.equal(created.parcel.handling, 'controlled');
  const record = ledger.detail('BOX-MIX');
  assert.deepEqual(record.items.map(item => item.id), ['LIST-1', 'LIST-2']);
  assert.equal(record.items[0].regime, 'rebate');
  assert.equal(record.items[1].handling, 'controlled');
  assert.equal(record.revision, 1);
  assert.equal(record.version, 1);
});

test('duplicate, malformed and oversized declarations leave no persisted records', context => {
  const { box, ledger } = fixture();
  context.after(() => ledger.close());
  const repeated = demoData();
  repeated.items[1].id = repeated.items[0].id;
  refuses(() => box('BOX-DUP', repeated), 'DUPLICATE_DECLARATION');
  const cumulative = demoData();
  cumulative.items[0].grams = 499999;
  cumulative.items[0].units = 3;
  refuses(() => box('BOX-HEAVY', cumulative), 'INVALID_NUMBER');
  const malformed = demoData();
  malformed.items[1].units = '1';
  refuses(() => box('BOX-TYPE', malformed), 'INVALID_NUMBER');
  const extra = demoData();
  extra.items[0].status = 'accepted';
  refuses(() => box('BOX-FIELD', extra), 'INVALID_FIELDS');
  const none = demoData();
  none.items = [];
  refuses(() => box('BOX-EMPTY', none), 'DECLARATION_COUNT');
  assert.deepEqual(ledger.page().records, []);
  assert.equal(ledger.epoch(), 0);
});

test('unrecognized labels are rejected before a new scan can invalidate prior observations', context => {
  const { box, scan, decide, inspect, ledger } = fixture();
  context.after(() => ledger.close());
  box('BOX-NOISE');
  scan('BOX-NOISE');
  decide('BOX-NOISE', 'LIST-1');
  inspect('BOX-NOISE');
  const original = ledger.detail('BOX-NOISE');
  const epoch = ledger.epoch();
  refuses(() => scan('BOX-NOISE', 2100, {
    counts: [{ id: 'LIST-1', units: 2 }, { id: 'LIST-1', units: 1 }]
  }), 'UNKNOWN_OR_DUPLICATE_SCAN', { id: 'LIST-1' });
  refuses(() => scan('BOX-NOISE', 2100, {
    counts: [{ id: 'LIST-3', units: 2 }]
  }), 'UNKNOWN_OR_DUPLICATE_SCAN', { id: 'LIST-3' });
  refuses(() => scan('BOX-NOISE', 2100, { seal: 'SEAL-UNKNOWN' }), 'SEAL_MISMATCH');
  assert.deepEqual(ledger.detail('BOX-NOISE'), original);
  assert.equal(ledger.epoch(), epoch);
});

test('missing items and out-of-tolerance weight remain visible without enabling either check', context => {
  const { box, scan, decide, inspect, ledger } = fixture();
  context.after(() => ledger.close());
  box('BOX-DIFF');
  const scanned = scan('BOX-DIFF', 2350, { counts: [{ id: 'LIST-1', units: 2 }] });
  assert.equal(scanned.parcel.waiting, 'discrepancy');
  assert.equal(scanned.parcel.discrepancyCount, 2);
  const review = ledger.detail('BOX-DIFF');
  assert.deepEqual(review.scan.discrepancies, [
    { id: 'LIST-2', expected: 1, measured: 0 },
    { field: 'grams', expected: 2100, measured: 2350, allowance: 105 }
  ]);
  refuses(() => decide('BOX-DIFF', 'LIST-1'), 'SCAN_REQUIRED');
  refuses(() => inspect('BOX-DIFF'), 'SCAN_REQUIRED');
  scan('BOX-DIFF', 2205);
  assert.deepEqual(ledger.detail('BOX-DIFF').scan.discrepancies, []);
  assert.equal(ledger.detail('BOX-DIFF').readiness.waiting, 'customs');
  scan('BOX-DIFF', 2206);
  assert.equal(ledger.detail('BOX-DIFF').scan.discrepancies[0].allowance, 105);
});

test('later valid scans reset clearance while transport retries do not create a new observation', context => {
  const { box, scan, decide, inspect, command, ledger } = fixture();
  context.after(() => ledger.close());
  box('BOX-RECHECK');
  scan('BOX-RECHECK');
  decide('BOX-RECHECK', 'LIST-1');
  decide('BOX-RECHECK', 'LIST-2');
  inspect('BOX-RECHECK');
  assert.equal(ledger.detail('BOX-RECHECK').readiness.ready, true);
  const update = command('BOX-RECHECK', 'scan', {
    seal: 'SEAL-1', grams: 2101, counts: [{ id: 'LIST-1', units: 2 }, { id: 'LIST-2', units: 1 }]
  });
  const first = ledger.execute(update);
  assert.equal(first.parcel.waiting, 'customs');
  decide('BOX-RECHECK', 'LIST-1');
  const replay = ledger.execute(update);
  assert.deepEqual(replay, { ...first, replayed: true });
  const current = ledger.detail('BOX-RECHECK');
  assert.equal(current.scan.generation, 2);
  assert.equal(current.scan.grams, 2101);
  assert.equal(current.inspection, null);
  assert.equal(current.decisions['LIST-1'].scan, 2);
  assert.equal(current.decisions['LIST-2'], undefined);
});

test('a changed seal starts a new declaration cycle and preserves operation chronology', context => {
  const { prepare, submit, scan, ledger } = fixture();
  context.after(() => ledger.close());
  prepare('BOX-REV');
  const revised = demoData();
  revised.items[1].grams = 950;
  refuses(() => submit('BOX-REV', 'revise', { ...revised, reason: '复秤' }), 'SEAL_REQUIRED');
  revised.seal = 'SEAL-2';
  const result = submit('BOX-REV', 'revise', { ...revised, reason: '复秤' });
  assert.equal(result.parcel.revision, 2);
  assert.equal(result.parcel.waiting, 'scan');
  assert.equal(ledger.detail('BOX-REV').revisionReason, '复秤');
  assert.deepEqual(ledger.detail('BOX-REV').decisions, {});
  assert.equal(ledger.detail('BOX-REV').inspection, null);
  refuses(() => scan('BOX-REV', 2150, { seal: 'SEAL-1' }), 'SEAL_MISMATCH');
  scan('BOX-REV', 2150);
  const updated = ledger.detail('BOX-REV');
  assert.equal(updated.scan.revision, 2);
  assert.equal(updated.scan.generation, 1);
  assert.equal(updated.scan.seal, 'SEAL-2');
  assert.deepEqual(ledger.history('BOX-REV').events.map(event => event.action),
    ['scan', 'revise', 'inspect', 'decide', 'decide', 'scan', 'register']);
});

test('independent holds report exactly which gate controls loading', context => {
  const { box, scan, decide, inspect, reserve, ledger } = fixture();
  context.after(() => ledger.close());
  box('BOX-HOLD');
  scan('BOX-HOLD');
  inspect('BOX-HOLD', 'xray', 'hold');
  decide('BOX-HOLD', 'LIST-1');
  decide('BOX-HOLD', 'LIST-2', 'hold');
  refuses(() => reserve('BOX-HOLD'), 'NOT_CLEARED', { waiting: 'customs', pendingLines: 1 });
  decide('BOX-HOLD', 'LIST-2');
  refuses(() => reserve('BOX-HOLD'), 'NOT_CLEARED', { waiting: 'security', pendingLines: 0 });
  inspect('BOX-HOLD');
  reserve('BOX-HOLD');
  const read = ledger.detail('BOX-HOLD');
  assert.equal(read.stage, 'allocated');
  assert.equal(read.inspection.outcome, 'pass');
  assert.deepEqual(Object.values(read.decisions).map(item => item.outcome), ['pass', 'pass']);
});

test('controlled contents require manual evidence and their reservation consumes both quotas', context => {
  const { box, scan, decide, inspect, reserve, ledger } = fixture();
  context.after(() => ledger.close());
  const data = demoData();
  data.items[1].handling = 'controlled';
  box('BOX-SPECIAL', data);
  scan('BOX-SPECIAL');
  decide('BOX-SPECIAL', 'LIST-1');
  decide('BOX-SPECIAL', 'LIST-2');
  refuses(() => inspect('BOX-SPECIAL'), 'MANUAL_REQUIRED');
  inspect('BOX-SPECIAL', 'manual');
  refuses(() => reserve('BOX-SPECIAL', 'ZX-612'), 'OVER_CONTROLLED_CAPACITY', { available: 0, required: 2100 });
  reserve('BOX-SPECIAL');
  const flight = ledger.flights().find(row => row.id === 'ZX-610');
  assert.equal(flight.grams, 2100);
  assert.equal(flight.controlledGrams, 2100);
  assert.equal(ledger.detail('BOX-SPECIAL').inspection.method, 'manual');
});
