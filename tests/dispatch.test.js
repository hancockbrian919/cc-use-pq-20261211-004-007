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

test('total capacity remains used after dispatch and release restores only reserved weight', context => {
  const { prepare, reserve, handOver, submit, ledger } = fixture();
  context.after(() => ledger.close());
  prepare('BOX-ALPHA', weighted(6500), 6500);
  prepare('BOX-BETA', weighted(5500), 5500);
  prepare('BOX-GAMMA', weighted(6100), 6100);
  reserve('BOX-ALPHA');
  handOver('BOX-ALPHA', 'RCPT-ALPHA');
  reserve('BOX-BETA');
  refuses(() => reserve('BOX-GAMMA'), 'OVER_CAPACITY', { available: 6000, required: 6100 });
  const view = ledger.flights().find(row => row.id === 'ZX-610');
  assert.equal(view.grams, 12000);
  assert.equal(view.handedOver, 1);
  assert.equal(view.reserved, 1);
  refuses(() => submit('BOX-ALPHA', 'release', { reason: '复秤' }), 'NOT_RESERVED');
  submit('BOX-BETA', 'release', { reason: '改航班' });
  assert.equal(ledger.detail('BOX-BETA').readiness.ready, true);
  reserve('BOX-GAMMA');
  const final = ledger.flights().find(row => row.id === 'ZX-610');
  assert.equal(final.grams, 12600);
  assert.equal(final.handedOver, 1);
  assert.equal(final.reserved, 1);
  assert.deepEqual(ledger.manifest('ZX-610').records.map(row => row.receipt), ['RCPT-ALPHA']);
});

test('handoff verifies both flight and seal and duplicate receipt atomically rolls back', context => {
  const { prepare, reserve, handOver, submit, ledger } = fixture();
  context.after(() => ledger.close());
  prepare('BOX-ONE');
  prepare('BOX-TWO');
  reserve('BOX-ONE');
  reserve('BOX-TWO');
  refuses(() => handOver('BOX-ONE', 'RCPT-ONE', 'ZX-612'), 'FLIGHT_MISMATCH');
  refuses(() => submit('BOX-ONE', 'dispatch', {
    seal: 'SEAL-99', flight: 'ZX-610', receipt: 'RCPT-ONE'
  }), 'SEAL_MISMATCH');
  handOver('BOX-ONE', 'RCPT-ONE');
  const before = ledger.detail('BOX-TWO');
  const existing = ledger.receipt('RCPT-ONE');
  const journal = ledger.epoch();
  refuses(() => handOver('BOX-TWO', 'RCPT-ONE'), 'RECEIPT_REUSED');
  assert.equal(ledger.epoch(), journal);
  assert.deepEqual(ledger.detail('BOX-TWO'), before);
  assert.deepEqual(ledger.receipt('RCPT-ONE'), existing);
  handOver('BOX-TWO', 'RCPT-TWO');
  const snapshot = ledger.receipt('RCPT-TWO');
  assert.equal(snapshot.revision, 1);
  assert.equal(snapshot.occurredAt, fixtureTime);
  assert.equal(snapshot.seal, 'SEAL-1');
  assert.equal(snapshot.lines.length, 2);
  assert.equal(snapshot.lines[0].checked.role, undefined);
  assert.equal(snapshot.lines[0].checked.actor, 'customs');
  assert.equal(snapshot.inspection.actor, 'security');
  assert.equal(snapshot.signedBy, 'ramp');
  assert.equal(snapshot.grams, 2100);
  assert.throws(() => ledger.receipt('RCPT-UNKNOWN'), { status: 404 });
});

test('rating or rescanning a reserved box requires a release and never alters a frozen receipt', context => {
  const { prepare, reserve, handOver, scan, decide, inspect, ledger, submit } = fixture();
  context.after(() => ledger.close());
  prepare('BOX-FROZEN');
  reserve('BOX-FROZEN');
  refuses(() => scan('BOX-FROZEN'), 'PARCEL_LOCKED', { stage: 'allocated' });
  refuses(() => decide('BOX-FROZEN', 'LIST-1', 'hold'), 'PARCEL_LOCKED', { stage: 'allocated' });
  refuses(() => inspect('BOX-FROZEN', 'xray', 'hold'), 'PARCEL_LOCKED', { stage: 'allocated' });
  submit('BOX-FROZEN', 'release', { reason: '补扫需解除预留' });
  scan('BOX-FROZEN', 2160);
  refuses(() => reserve('BOX-FROZEN'), 'NOT_CLEARED', { waiting: 'customs' });
  decide('BOX-FROZEN', 'LIST-1');
  decide('BOX-FROZEN', 'LIST-2');
  inspect('BOX-FROZEN');
  reserve('BOX-FROZEN');
  handOver('BOX-FROZEN', 'RCPT-FROZEN');
  const initial = ledger.receipt('RCPT-FROZEN');
  refuses(() => scan('BOX-FROZEN', 2110), 'PARCEL_LOCKED', { stage: 'dispatched' });
  refuses(() => handOver('BOX-FROZEN', 'RCPT-OTHER'), 'NOT_RESERVED');
  assert.equal(initial.grams, 2160);
  assert.equal(initial.lines[1].checked.scan, 2);
  assert.deepEqual(ledger.receipt('RCPT-FROZEN'), initial);
});

test('journal replay survives reopen and stale windows from two independent connections', context => {
  const directory = mkdtempSync(join(tmpdir(), 'freight-ledger-'));
  const path = join(directory, 'data.sqlite');
  const opened = [];
  context.after(() => {
    for (const connection of opened) connection.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const primary = fixture(path);
  opened.push(primary.ledger);
  primary.box('BOX-SHARED');
  const peer = new Ledger(path, () => new Date(fixtureTime));
  opened.push(peer);
  const other = operator(peer, 'PEER');
  const data = { seal: 'SEAL-1', grams: 2100, counts: [{ id: 'LIST-1', units: 2 }, { id: 'LIST-2', units: 1 }] };
  const secondWindow = other.command('BOX-SHARED', 'scan', data);
  const firstWindow = primary.command('BOX-SHARED', 'scan', data);
  const result = primary.ledger.execute(firstWindow);
  refuses(() => peer.execute(secondWindow), 'STALE_VERSION', { currentVersion: 2 });
  opened.shift().close();
  const restarted = new Ledger(path);
  opened.push(restarted);
  assert.deepEqual(restarted.execute(firstWindow), { ...result, replayed: true });
  refuses(() => restarted.execute({ ...firstWindow, data: { ...data, grams: 2140 } }), 'REQUEST_REUSED');
  assert.equal(restarted.detail('BOX-SHARED').scan.generation, 1);
  assert.deepEqual(restarted.history('BOX-SHARED').events.map(event => event.version), [2, 1]);
});

test('live queue rejects shifting pages while airborne receipts remain pinned to selected cutoff', context => {
  const { prepare, reserve, handOver, box, ledger } = fixture();
  context.after(() => ledger.close());
  for (const id of ['BOX-A', 'BOX-B']) {
    prepare(id);
    reserve(id);
  }
  handOver('BOX-A', 'RCPT-A');
  handOver('BOX-B', 'RCPT-C');
  const queue = ledger.page({ limit: 1 });
  const manifest = ledger.manifest('ZX-610', { limit: 1 });
  assert.equal(queue.next, 'BOX-A');
  assert.equal(manifest.next, 'RCPT-A');
  prepare('BOX-C');
  reserve('BOX-C');
  handOver('BOX-C', 'RCPT-B');
  box('BOX-D');
  refuses(() => ledger.page({ after: queue.next, epoch: queue.epoch }), 'PAGE_CHANGED');
  refuses(() => ledger.manifest('ZX-610', { after: 'RCPT-A' }), 'MANIFEST_TOKEN');
  const advanced = ledger.manifest('ZX-610', { after: manifest.next, cutoff: manifest.cutoff });
  assert.deepEqual(advanced.records.map(record => record.receipt), ['RCPT-C']);
  assert.equal(advanced.next, null);
  assert.equal(advanced.cutoff, manifest.cutoff);
  assert.deepEqual(ledger.manifest('ZX-610').records.map(record => record.receipt), ['RCPT-A', 'RCPT-B', 'RCPT-C']);
  assert.deepEqual(ledger.manifest('ZX-612').records, []);
  assert.deepEqual(ledger.page({ waiting: 'scan' }).records.map(record => record.id), ['BOX-D']);
});

test('history navigation uses exclusive sequence boundaries despite new operations', context => {
  const { box, scan, ledger } = fixture();
  context.after(() => ledger.close());
  box('BOX-HISTORY');
  for (let i = 0; i < 17; i++) scan('BOX-HISTORY', 2100 + i);
  const first = ledger.history('BOX-HISTORY');
  assert.equal(first.events.length, 15);
  assert.equal(first.events[0].version, 18);
  assert.equal(first.events.at(-1).version, 4);
  assert.equal(first.next, first.events.at(-1).seq);
  scan('BOX-HISTORY', 2200);
  const second = ledger.history('BOX-HISTORY', first.next);
  assert.deepEqual(second.events.map(item => item.version), [3, 2, 1]);
  assert.equal(second.next, null);
  assert.equal(ledger.history('BOX-HISTORY').events[0].version, 19);
  assert.equal(ledger.detail('BOX-HISTORY').scan.grams, 2200);
});

test('old scan inputs and outcomes stay inspectable after correction without entering lightweight history', context => {
  const { box, scan, submit, ledger } = fixture();
  context.after(() => ledger.close());
  box('BOX-TRACE');
  scan('BOX-TRACE', 2111, { counts: [{ id: 'LIST-1', units: 2 }] });
  const versionTwo = ledger.history('BOX-TRACE').events[0];
  assert.equal(versionTwo.evidence, undefined);
  assert.equal(versionTwo.action, 'scan');
  assert.equal(versionTwo.version, 2);
  const proposal = demoData();
  proposal.seal = 'SEAL-REVISED';
  submit('BOX-TRACE', 'revise', { ...proposal, reason: '旧封签重新更正' });
  scan('BOX-TRACE');
  const snapshot = ledger.historyFact('BOX-TRACE', versionTwo.seq);
  assert.equal(snapshot.evidence.seal, 'SEAL-1');
  assert.equal(snapshot.evidence.grams, 2111);
  assert.deepEqual(snapshot.evidence.counts, [{ id: 'LIST-1', units: 2 }]);
  assert.equal(snapshot.result.waiting, 'discrepancy');
  assert.equal(snapshot.result.revision, 1);
  assert.equal(ledger.detail('BOX-TRACE').revision, 2);
  box('BOX-OTHER');
  assert.throws(() => ledger.historyFact('BOX-OTHER', versionTwo.seq), { status: 404 });
});
