import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Ledger } from '../station/ledger.js';
import { demoData } from '../station/sample.js';
import { fixture, fixtureTime, operator, refuses } from './workflow.js';

function weighted(grams, handling = 'general') {
  const data = demoData();
  data.items = [{ ...data.items[0], units: 1, grams, handling }];
  return data;
}

test('group booking locks total and controlled capacity and blocks outsiders until release', context => {
  const { ledger, box, prepare, book } = fixture();
  context.after(() => ledger.close());
  box('BOX-G1'); box('BOX-G2'); box('BOX-G3');
  const controlled = demoData();
  controlled.items[1].handling = 'controlled';
  prepare('BOX-G4', controlled, 2100, 'manual');
  const result = book('GRP-1', ['BOX-G1', 'BOX-G2', 'BOX-G3', 'BOX-G4']);
  assert.equal(result.group.stage, 'active');
  assert.deepEqual(result.group.members.map(member => member.parcel),
    ['BOX-G1', 'BOX-G2', 'BOX-G3', 'BOX-G4']);
  for (const id of ['BOX-G1', 'BOX-G2', 'BOX-G3', 'BOX-G4']) {
    const parcel = ledger.detail(id);
    assert.equal(parcel.stage, 'allocated');
    assert.equal(parcel.allocation.group, 'GRP-1');
    assert.equal(parcel.allocation.flight, 'ZX-610');
  }
  const flight = ledger.flights().find(item => item.id === 'ZX-610');
  assert.equal(flight.grams, 8400);
  assert.equal(flight.controlledGrams, 2100);
  assert.equal(flight.reserved, 4);

  prepare('BOX-OUT', weighted(10000), 10000);
  refuses(() => ledger.execute({
    request: 'REQ-OUT-1', parcel: 'BOX-OUT', version: ledger.detail('BOX-OUT').version,
    role: 'ramp', action: 'allocate', data: { flight: 'ZX-610' }
  }), 'OVER_CAPACITY', { available: 9600, required: 10000 });

  refuses(() => book('GRP-2', ['BOX-G1']), 'MEMBER_NOT_OPEN', { member: 'BOX-G1', stage: 'allocated' });
  refuses(() => book('GRP-3', ['BOX-G2']), 'MEMBER_NOT_OPEN');
  // controlled member cannot be booked onto a flight without controlled allowance
  box('BOX-G5'); prepare('BOX-G6', controlled, 2100, 'manual');
  refuses(() => book('GRP-4', ['BOX-G5', 'BOX-G6'], 'ZX-612'),
    'OVER_CONTROLLED_CAPACITY', { available: 0, required: 2100 });
  // malformed group inputs
  refuses(() => book('grp-lower', ['BOX-G5']), 'INVALID_CODE');
  refuses(() => book('GRP-5', ['BOX-G5'], 'ZX-610', '2026-12-11T00:10:00.000Z'),
    'DEADLINE_PASSED');
  refuses(() => book('GRP-6', ['BOX-G5', 'BOX-MISSING']), 'UNKNOWN_MEMBER', { member: 'BOX-MISSING' });
  refuses(() => book('GRP-7', ['BOX-G5', 'BOX-G5']), 'DUPLICATE_MEMBER', { member: 'BOX-G5' });
});

test('subset handoff only admits cleared members, freezes group receipts and survives retries', context => {
  const { ledger, box, prepare, scan, decide, inspect, book, groupHandoff } = fixture();
  context.after(() => ledger.close());
  prepare('BOX-A'); prepare('BOX-B');
  box('BOX-C'); // registered only: not scanned, not cleared
  book('GRP-8', ['BOX-A', 'BOX-B', 'BOX-C']);

  // uncleared member cannot join the first wave
  refuses(() => groupHandoff('GRP-8', ['BOX-C'], ['RCPT-C-EARLY']), 'NOT_CLEARED');

  const first = groupHandoff('GRP-8', ['BOX-A', 'BOX-B'], ['RCPT-A', 'RCPT-B']);
  assert.equal(first.group.stage, 'active');
  assert.deepEqual(first.parcels.map(parcel => parcel.receipt), ['RCPT-A', 'RCPT-B']);
  for (const receipt of ['RCPT-A', 'RCPT-B']) {
    const frozen = ledger.receipt(receipt);
    assert.equal(frozen.group, 'GRP-8');
    assert.equal(frozen.flight, 'ZX-610');
    assert.equal(frozen.seal, 'SEAL-1');
  }
  // network retry with the same request returns the original result, no double deduction
  const logged = ledger.database.prepare('SELECT request FROM group_journal WHERE action=?')
    .get('groupDispatch').request;
  const retry = ledger.execute({
    request: logged,
    parcel: 'BOX-A', version: 0,
    role: 'ramp', action: 'groupDispatch',
    data: { group: 'GRP-8', handoffs: [
      { parcel: 'BOX-A', seal: 'SEAL-1', receipt: 'RCPT-A' },
      { parcel: 'BOX-B', seal: 'SEAL-1', receipt: 'RCPT-B' }
    ] }
  });
  assert.equal(retry.replayed, true);
  assert.equal(ledger.flights().find(item => item.id === 'ZX-610').handedOver, 2);
  // the same request id with different content is a conflict, not another handoff
  refuses(() => ledger.execute({
    request: logged,
    parcel: 'BOX-A', version: 0,
    role: 'ramp', action: 'groupDispatch',
    data: { group: 'GRP-8', handoffs: [{ parcel: 'BOX-A', seal: 'SEAL-1', receipt: 'RCPT-OTHER' }] }
  }), 'REQUEST_REUSED');

  // already handed member cannot be handed again
  refuses(() => groupHandoff('GRP-8', ['BOX-A'], ['RCPT-A2']), 'NOT_RESERVED');
  // seal mismatch and outsider rejection
  refuses(() => groupHandoff('GRP-8', ['BOX-A'], ['RCPT-X']), 'NOT_RESERVED');
  prepare('BOX-D');
  refuses(() => groupHandoff('GRP-8', ['BOX-D'], ['RCPT-D']), 'NOT_GROUP_MEMBER', { parcel: 'BOX-D' });


  // late member clears at another seat while keeping the promise, then completes the group
  scan('BOX-C');
  decide('BOX-C', 'LIST-1'); decide('BOX-C', 'LIST-2'); inspect('BOX-C');
  const second = groupHandoff('GRP-8', ['BOX-C'], ['RCPT-C']);
  assert.equal(second.group.stage, 'completed');
  assert.equal(ledger.groupDetail('GRP-8').stage, 'completed');
  const flight = ledger.flights().find(item => item.id === 'ZX-610');
  assert.equal(flight.grams, 6300);
  assert.equal(flight.handedOver, 3);
  assert.equal(flight.reserved, 0);
  assert.equal(ledger.receipt('RCPT-C').group, 'GRP-8');
});

test('group handoff rejects scan discrepancies, failed checks and seal mismatches', context => {
  const { ledger, prepare, box, scan, decide, inspect, book, handGroup, versionOf } = fixture();
  context.after(() => ledger.close());
  prepare('BOX-OK');
  box('BOX-HOLD');
  scan('BOX-HOLD', 2350, { counts: [{ id: 'LIST-1', units: 2 }] }); // discrepancies remain
  book('GRP-9', ['BOX-OK', 'BOX-HOLD']);
  refuses(() => handGroup('GRP-9', [{ parcel: 'BOX-HOLD', seal: 'SEAL-1', receipt: 'RCPT-H1' }]),
    'NOT_CLEARED');

  // repair scan + partial customs still blocks
  scan('BOX-HOLD');
  decide('BOX-HOLD', 'LIST-1');
  refuses(() => handGroup('GRP-9', [{ parcel: 'BOX-HOLD', seal: 'SEAL-1', receipt: 'RCPT-H2' }]),
    'NOT_CLEARED');
  decide('BOX-HOLD', 'LIST-2'); inspect('BOX-HOLD');
  refuses(() => handGroup('GRP-9', [{ parcel: 'BOX-HOLD', seal: 'SEAL-9', receipt: 'RCPT-H3' }]),
    'SEAL_MISMATCH', { parcel: 'BOX-HOLD' });
  // duplicate receipt within one request
  refuses(() => handGroup('GRP-9', [
    { parcel: 'BOX-OK', seal: 'SEAL-1', receipt: 'RCPT-SAME' },
    { parcel: 'BOX-HOLD', seal: 'SEAL-1', receipt: 'RCPT-SAME' }
  ]), 'DUPLICATE_RECEIPT', { receipt: 'RCPT-SAME' });
  // receipt already used by another frozen handoff
  handGroup('GRP-9', [{ parcel: 'BOX-OK', seal: 'SEAL-1', receipt: 'RCPT-USED' }]);
  refuses(() => handGroup('GRP-9', [{ parcel: 'BOX-HOLD', seal: 'SEAL-1', receipt: 'RCPT-USED' }]),
    'RECEIPT_REUSED');
  handGroup('GRP-9', [{ parcel: 'BOX-HOLD', seal: 'SEAL-1', receipt: 'RCPT-H4' }]);
  assert.equal(versionOf('BOX-HOLD'), ledger.detail('BOX-HOLD').version);
});

test('after the deadline undelivered shares return to the pool while frozen receipts stay pinned', context => {
  const directory = mkdtempSync(join(tmpdir(), 'freight-group-'));
  const path = join(directory, 'data.sqlite');
  const holder = { now: fixtureTime };
  const ledger = new Ledger(path, () => new Date(holder.now));
  context.after(() => {
    if (ledger.database.open) ledger.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const { prepare, box, book, groupHandoff, command } = operator(ledger);
  prepare('BOX-E1'); prepare('BOX-E2'); box('BOX-E3');
  book('GRP-E', ['BOX-E1', 'BOX-E2', 'BOX-E3'], 'ZX-615', '2026-12-11T05:00:00.000Z');
  groupHandoff('GRP-E', ['BOX-E1'], ['RCPT-E1']);
  const before = ledger.flights().find(flight => flight.id === 'ZX-615');
  assert.equal(before.grams, 6300);
  assert.equal(before.reserved, 2);

  holder.now = '2026-12-11T05:30:00.000Z';
  // expired promise can no longer be used
  refuses(() => ledger.execute(command('BOX-E2', 'groupDispatch', {
    group: 'GRP-E', handoffs: [{ parcel: 'BOX-E2', seal: 'SEAL-1', receipt: 'RCPT-LATE' }]
  })), 'GROUP_CLOSED');
  const group = ledger.groupDetail('GRP-E');
  assert.equal(group.stage, 'expired');
  assert.equal(group.settledAt, holder.now);
  for (const id of ['BOX-E2', 'BOX-E3']) assert.equal(ledger.detail(id).stage, 'open');
  const after = ledger.flights().find(flight => flight.id === 'ZX-615');
  assert.equal(after.grams, 2100);
  assert.equal(after.reserved, 0);
  assert.equal(after.handedOver, 1);
  // frozen receipt and real load stay unchanged
  assert.equal(ledger.receipt('RCPT-E1').grams, 2100);
  assert.equal(ledger.detail('BOX-E1').stage, 'dispatched');

  // external loose cargo backfills the returned pool through a normal solo reservation;
  // the solo capacity check must exclude the expired group's returned reservations.
  prepare('BOX-FILL', weighted(8000), 8000);
  const fill = command('BOX-FILL', 'allocate', { flight: 'ZX-615' });
  ledger.execute(fill);
  assert.equal(ledger.flights().find(flight => flight.id === 'ZX-615').grams, 10100);
  // a box heavier than the remaining pool is still rejected against the live pool
  prepare('BOX-HEAVY', weighted(20000), 20000);
  refuses(() => ledger.execute(command('BOX-HEAVY', 'allocate', { flight: 'ZX-615' })),
    'OVER_CAPACITY', { available: 14900, required: 20000 });

  // state survives reopen
  const reopened = new Ledger(path, () => new Date(holder.now));
  context.after(() => reopened.close());
  assert.equal(reopened.groupDetail('GRP-E').stage, 'expired');
  assert.equal(reopened.flights().find(flight => flight.id === 'ZX-615').grams, 10100);
});

test('group members cannot use solo release or dispatch, and reuse of request ids is rejected', context => {
  const { ledger, prepare, book, submit, groupHandoff } = fixture();
  context.after(() => ledger.close());
  prepare('BOX-S1'); prepare('BOX-S2');
  const booked = book('GRP-S', ['BOX-S1', 'BOX-S2']);
  refuses(() => submit('BOX-S1', 'release', { reason: '改配' }), 'GROUP_PARCEL');
  refuses(() => submit('BOX-S1', 'dispatch', {
    seal: 'SEAL-1', flight: 'ZX-610', receipt: 'RCPT-SOLO'
  }), 'GROUP_PARCEL');
  // distinct content with the same request id is rejected
  const original = booked && ledger.groupDetail('GRP-S');
  assert.equal(original.id, 'GRP-S');
  const duplicate = {
    request: ledger.database.prepare('SELECT request FROM group_journal WHERE action=?')
      .get('bookGroup').request,
    parcel: 'BOX-S1', version: ledger.detail('BOX-S1').version,
    role: 'ramp', action: 'bookGroup',
    data: { group: 'GRP-OTHER', flight: 'ZX-610', deadline: '2026-12-11T07:00:00.000Z', members: ['BOX-S1'] }
  };
  refuses(() => ledger.execute(duplicate), 'REQUEST_REUSED');
  groupHandoff('GRP-S', ['BOX-S1'], ['RCPT-S1']);
  assert.equal(ledger.receipt('RCPT-S1').group, 'GRP-S');
});

test('group journal replays atomically and failed group commands leave no partial state', context => {
  const { ledger, prepare, box, book, command, versionOf } = fixture();
  context.after(() => ledger.close());
  prepare('BOX-P1'); box('BOX-P2');
  const failing = command('BOX-P1', 'bookGroup', {
    group: 'GRP-P', flight: 'ZX-610', deadline: '2026-12-11T06:00:00.000Z',
    members: ['BOX-P1', 'BOX-UNKNOWN']
  });
  refuses(() => ledger.execute(failing), 'UNKNOWN_MEMBER');
  assert.equal(ledger.groupEpoch(), 0);
  assert.deepEqual(ledger.groupList(), []);
  assert.equal(ledger.detail('BOX-P1').stage, 'open');

  const ok = command('BOX-P1', 'bookGroup', {
    group: 'GRP-P', flight: 'ZX-610', deadline: '2026-12-11T06:00:00.000Z', members: ['BOX-P1', 'BOX-P2']
  });
  const first = ledger.execute(ok);
  assert.equal(first.replayed, false);
  const replay = ledger.execute(ok);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.group, first.group);
  assert.equal(versionOf('BOX-P1'), ledger.detail('BOX-P1').version);
  // a handoff that fails on the second member rolls back the first
  prepare('BOX-P3');
  const broken = command('BOX-P1', 'groupDispatch', {
    group: 'GRP-P',
    handoffs: [
      { parcel: 'BOX-P1', seal: 'SEAL-1', receipt: 'RCPT-P1' },
      { parcel: 'BOX-P3', seal: 'SEAL-1', receipt: 'RCPT-P3' }
    ]
  });
  refuses(() => ledger.execute(broken), 'NOT_GROUP_MEMBER');
  assert.equal(ledger.detail('BOX-P1').stage, 'allocated');
  assert.throws(() => ledger.receipt('RCPT-P1'), { status: 404 });
});
