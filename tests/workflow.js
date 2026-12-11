import assert from 'node:assert/strict';
import { Ledger } from '../station/ledger.js';
import { demoData } from '../station/sample.js';

export const fixtureTime = '2026-12-11T00:15:30.000Z';

export function fixture(path = ':memory:') {
  const ledger = new Ledger(path, () => new Date(fixtureTime));
  return { ledger, ...operator(ledger) };
}

const roleFor = {
  register: 'warehouse',
  revise: 'warehouse',
  scan: 'warehouse',
  decide: 'customs',
  inspect: 'security',
  allocate: 'ramp',
  release: 'ramp',
  dispatch: 'ramp',
  bookGroup: 'ramp',
  groupDispatch: 'ramp'
};

export function operator(ledger, prefix = 'REQ') {
  let sequence = 0;
  const command = (parcel, action, data, overrides = {}) => ({
    parcel,
    action,
    data,
    role: roleFor[action],
    request: prefix + '-' + ++sequence,
    version: action === 'register' ? 0 : ledger.detail(parcel).version,
    ...overrides
  });
  const submit = (...args) => ledger.execute(command(...args));
  const box = (id, data = demoData()) => submit(id, 'register', data);
  const scan = (id, grams = 2100, changes = {}) => submit(id, 'scan', {
    seal: ledger.detail(id).seal,
    grams,
    counts: ledger.detail(id).items.map(row => ({ id: row.id, units: row.units })),
    ...changes
  });
  const decide = (id, line, outcome = 'pass') => submit(id, 'decide', {
    id: line,
    outcome,
    reason: '清单核对记录 ' + line
  });
  const inspect = (id, method = 'xray', outcome = 'pass') => submit(id, 'inspect', {
    method,
    outcome,
    reason: '安检试验'
  });
  const prepare = (id, data = demoData(), grams = 2100, method = 'xray') => {
    box(id, data);
    scan(id, grams);
    for (const item of data.items) decide(id, item.id);
    inspect(id, method);
  };
  const reserve = (id, flight = 'ZX-610') => submit(id, 'allocate', { flight });
  const handOver = (id, receipt, flight = 'ZX-610') => submit(id, 'dispatch', {
    seal: ledger.detail(id).seal,
    receipt,
    flight
  });
  const versionOf = id => ledger.detail(id).version;
  const book = (group, members, flight = 'ZX-610', deadline = '2026-12-11T06:00:00.000Z') =>
    ledger.execute({
      request: prefix + '-GRP-' + ++sequence,
      parcel: members[0],
      version: versionOf(members[0]),
      role: 'ramp',
      action: 'bookGroup',
      data: { group, flight, deadline, members }
    });
  const handGroup = (group, handoffs, anchor = handoffs[0].parcel) =>
    ledger.execute({
      request: prefix + '-GH-' + ++sequence,
      parcel: anchor,
      version: versionOf(anchor),
      role: 'ramp',
      action: 'groupDispatch',
      data: { group, handoffs }
    });
  const groupHandoff = (group, members, receipts) => handGroup(group, members.map((id, index) => ({
    parcel: id,
    seal: ledger.detail(id).seal,
    receipt: receipts[index]
  })));
  return {
    command, submit, box, scan, decide, inspect, prepare, reserve, handOver,
    book, handGroup, groupHandoff, versionOf
  };
}

export function refuses(action, errorCode, fields = {}) {
  assert.throws(action, error => {
    assert.equal(error.code, errorCode);
    for (const [key, value] of Object.entries(fields)) assert.deepEqual(error.facts[key], value);
    return true;
  });
}
