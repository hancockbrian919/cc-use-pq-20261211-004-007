import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gateway } from '../station/gateway.js';
import { seed, demoData } from '../station/sample.js';
import { fixture } from './workflow.js';

async function service(context) {
  const assets = await mkdtemp(join(tmpdir(), 'freight-gateway-'));
  const data = fixture();
  const server = gateway(data.ledger, assets);
  context.after(async () => {
    if (server.listening) {
      const shutdown = once(server, 'close');
      server.close();
      await shutdown;
    }
    data.ledger.close();
    await rm(assets, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const send = (path, options) => fetch(origin + path, options);
  return { ...data, origin, assets, send };
}

async function payload(send, path, status, options) {
  const response = await send(path, options);
  assert.equal(response.status, status);
  assert.match(response.headers.get('content-type'), /^application\/json/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return response.json();
}

function post(value, type = 'application/json') {
  return {
    method: 'POST',
    headers: { 'Content-Type': type },
    body: typeof value === 'string' ? value : JSON.stringify(value)
  };
}

test('queue contains only page summaries and selected detail contains declared quantities', async context => {
  const { ledger, send } = await service(context);
  seed(ledger, 42);
  const first = await payload(send, '/api/queue?limit=3&waiting=scan', 200);
  assert.deepEqual(first.records.map(row => row.id), ['BOX-001', 'BOX-002', 'BOX-003']);
  assert.deepEqual(first.counts, [{ waiting: 'scan', quantity: 42 }]);
  assert.equal(first.next, 'BOX-003');
  for (const record of first.records) {
    assert.equal(record.lines, 2);
    assert.equal(record.items, undefined);
    assert.equal(record.seal, undefined);
    assert.equal(record.decisions, undefined);
  }
  const continued = await payload(send, '/api/queue?limit=3&waiting=scan&after='
    + first.next + '&epoch=' + first.epoch, 200);
  assert.deepEqual(continued.records.map(row => row.id), ['BOX-004', 'BOX-005', 'BOX-006']);
  const open = await payload(send, '/api/parcels/BOX-007', 200);
  assert.equal(open.seal, 'SEAL-007');
  assert.equal(open.items.length, 2);
  assert.equal(open.items[1].handling, 'controlled');
  assert.equal(open.items[0].units, 2);
  assert.equal(open.readiness.waiting, 'scan');
  assert.equal((await payload(send, '/api/parcels/BOX-099', 404)).code, 'NOT_FOUND');
  assert.equal((await payload(send, '/api/queue?limit=one', 400)).code, 'INVALID_NUMBER');
  assert.equal((await payload(send, '/api/queue?limit=26', 422)).code, 'INVALID_NUMBER');
});

test('HTTP rejects malformed input, wrong office and stale writes, leaving a readable journal', async context => {
  const { send, command } = await service(context);
  const registration = command('BOX-NET', 'register', demoData());
  assert.equal((await payload(send, '/api/commands', 405)).code, 'BAD_METHOD');
  assert.equal((await payload(send, '/api/commands', 415, post(registration, 'text/plain'))).code, 'CONTENT_TYPE');
  assert.equal((await payload(send, '/api/commands', 400, post('{'))).code, 'INVALID_JSON');
  assert.equal((await payload(send, '/api/commands', 413, post(' '.repeat(18100)))).code, 'BODY_LIMIT');
  assert.equal((await payload(send, '/api/commands', 422, post({ ...registration, role: 'customs' }))).code, 'WRONG_ROLE');
  const first = await payload(send, '/api/commands', 201, post(registration));
  assert.equal(first.replayed, false);
  const data = registration.data;
  const reordered = { ...registration, data: { items: data.items, seal: data.seal } };
  assert.deepEqual(await payload(send, '/api/commands', 200, post(reordered)), { ...first, replayed: true });
  const scan = command('BOX-NET', 'scan', {
    seal: 'SEAL-1',
    grams: 2100,
    counts: [{ id: 'LIST-1', units: 2 }, { id: 'LIST-2', units: 1 }]
  });
  const result = await payload(send, '/api/commands', 201, post(scan));
  assert.equal(result.parcel.waiting, 'customs');
  const outdated = await payload(send, '/api/commands', 409, post({ ...scan, request: 'REQ-STALE' }));
  assert.deepEqual(outdated.facts, { currentVersion: 2 });
  assert.equal(outdated.code, 'STALE_VERSION');
  const history = await payload(send, '/api/parcels/BOX-NET/history', 200);
  assert.deepEqual(history.events.map(event => event.action), ['scan', 'register']);
  assert.equal(history.next, null);
  assert.equal((await payload(send, '/api/queue', 405, post({}))).code, 'BAD_METHOD');
});

test('immutable manifest cursor and receipt queries share a single committed handoff', async context => {
  const { send, prepare, reserve, handOver } = await service(context);
  for (const id of ['BOX-ONE', 'BOX-TWO', 'BOX-THREE']) {
    prepare(id);
    reserve(id);
  }
  handOver('BOX-ONE', 'RCPT-A');
  handOver('BOX-TWO', 'RCPT-C');
  const first = await payload(send, '/api/flights/ZX-610/receipts?limit=1', 200);
  assert.equal(first.next, 'RCPT-A');
  assert.equal(first.records[0].parcel, 'BOX-ONE');
  assert.equal(first.records[0].grams, 2100);
  assert.equal(first.records[0].lines, undefined);
  handOver('BOX-THREE', 'RCPT-B');
  const continued = await payload(send, '/api/flights/ZX-610/receipts?after=RCPT-A&cutoff=' + first.cutoff, 200);
  assert.deepEqual(continued.records.map(record => record.receipt), ['RCPT-C']);
  const current = await payload(send, '/api/flights/ZX-610/receipts', 200);
  assert.deepEqual(current.records.map(record => record.receipt), ['RCPT-A', 'RCPT-B', 'RCPT-C']);
  const receipt = await payload(send, '/api/receipts/RCPT-B', 200);
  assert.equal(receipt.parcelId, 'BOX-THREE');
  assert.equal(receipt.flight, 'ZX-610');
  assert.equal(receipt.lines[0].checked.outcome, 'pass');
  assert.equal(receipt.inspection.outcome, 'pass');
  const flights = await payload(send, '/api/flights', 200);
  const active = flights.find(flight => flight.id === 'ZX-610');
  assert.equal(active.grams, 6300);
  assert.equal(active.handedOver, 3);
  assert.equal(active.reserved, 0);
});

test('group booking and subset handoff flow through the HTTP API with idempotent retries', async context => {
  const { send, prepare, box, ledger, command } = await service(context);
  prepare('BOX-H1'); prepare('BOX-H2'); box('BOX-H3');
  const booking = command('BOX-H1', 'bookGroup', {
    group: 'GRP-WEB', flight: 'ZX-610', deadline: '2026-12-11T06:00:00.000Z',
    members: ['BOX-H1', 'BOX-H2', 'BOX-H3']
  });
  const booked = await payload(send, '/api/commands', 201, post(booking));
  assert.equal(booked.group.id, 'GRP-WEB');
  assert.equal(booked.parcels.length, 3);
  assert.deepEqual((await payload(send, '/api/groups', 200)).map(group => group.id), ['GRP-WEB']);
  const detail = await payload(send, '/api/groups/GRP-WEB', 200);
  assert.equal(detail.flight, 'ZX-610');
  assert.equal(detail.members[2].stage, 'allocated');
  assert.equal((await payload(send, '/api/groups/GRP-GONE', 404)).code, 'NOT_FOUND');

  const handoff = command('BOX-H1', 'groupDispatch', {
    group: 'GRP-WEB',
    handoffs: [
      { parcel: 'BOX-H1', seal: 'SEAL-1', receipt: 'RCPT-W1' },
      { parcel: 'BOX-H2', seal: 'SEAL-1', receipt: 'RCPT-W2' }
    ]
  });
  const handed = await payload(send, '/api/commands', 201, post(handoff));
  assert.deepEqual(handed.parcels.map(parcel => parcel.receipt), ['RCPT-W1', 'RCPT-W2']);
  // exact retry returns the stored result instead of deducting twice
  const replay = await payload(send, '/api/commands', 200, post(handoff));
  assert.equal(replay.replayed, true);
  const receipt = await payload(send, '/api/receipts/RCPT-W1', 200);
  assert.equal(receipt.group, 'GRP-WEB');
  const flight = (await payload(send, '/api/flights', 200)).find(item => item.id === 'ZX-610');
  assert.equal(flight.handedOver, 2);
  assert.equal(flight.reserved, 1);
  // wrong role is rejected at the protocol layer for group actions too
  assert.equal((await payload(send, '/api/commands', 422,
    post({ ...booking, request: 'REQ-ROLE-GRP', role: 'customs' }))).code, 'WRONG_ROLE');
  assert.equal(ledger.groupDetail('GRP-WEB').events.length, 2);
});

test('browser assets expose only built public resources with mode-specific caching', async context => {
  const { send, assets } = await service(context);
  for (const mode of ['split', 'single']) {
    const folder = join(assets, mode);
    await mkdir(folder);
    await writeFile(join(folder, 'index.html'), '<title>' + mode + '</title>');
    await writeFile(join(folder, 'desk.js'), 'export const mode = ' + JSON.stringify(mode));
    await writeFile(join(folder, 'warehouse-a1234567.js'), 'export const mode = "warehouse"');
    await writeFile(join(folder, 'private.txt'), 'never served');
  }
  const root = await send('/');
  assert.equal(root.status, 200);
  assert.equal(await root.text(), '<title>split</title>');
  const single = await send('/single/');
  assert.equal(single.status, 200);
  assert.equal(await single.text(), '<title>single</title>');
  const entry = await send('/split/desk.js');
  assert.equal(entry.status, 200);
  assert.match(entry.headers.get('content-type'), /^text\/javascript/);
  assert.equal(entry.headers.get('cache-control'), 'no-cache');
  const chunk = await send('/split/warehouse-a1234567.js');
  assert.equal(chunk.status, 200);
  assert.match(chunk.headers.get('cache-control'), /immutable/);
  assert.match(chunk.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(chunk.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await payload(send, '/split/private.txt', 404)).code, 'NOT_FOUND');
  assert.equal((await payload(send, '/node_modules/package.js', 404)).code, 'NOT_FOUND');
  assert.equal((await payload(send, '/split/absent.js', 404)).code, 'NOT_FOUND');
});
