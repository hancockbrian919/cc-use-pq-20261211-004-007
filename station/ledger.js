import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { code, integer, text, choice, object, conflict, requireFact, notFound, roles } from '../freight/terms.js';
import { register, revise, recordScan, declarationSummary } from '../freight/declarations.js';
import { decideDeclaration, inspectParcel, readiness } from '../freight/checkpoint.js';
import { allocate, release, dispatch, frozenHandoff, flightUsage, flightCatalog } from '../freight/ramp.js';
import { bookGroup, handGroup, expiredGroups } from '../freight/groups.js';

const tables = String.raw`
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 3000;
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS parcels (
    id TEXT PRIMARY KEY, version INTEGER NOT NULL, stage TEXT NOT NULL,
    waiting TEXT NOT NULL, flight TEXT, json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS flight_stage ON parcels(flight, stage);
  CREATE INDEX IF NOT EXISTS waiting_parcels ON parcels(waiting, id);
  CREATE TABLE IF NOT EXISTS journal (
    seq INTEGER PRIMARY KEY, request TEXT NOT NULL UNIQUE, digest TEXT NOT NULL,
    parcel TEXT NOT NULL REFERENCES parcels(id), version INTEGER NOT NULL,
    role TEXT NOT NULL, action TEXT NOT NULL, stamp TEXT NOT NULL, response TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS parcel_events ON journal(parcel, seq DESC);
  CREATE TABLE IF NOT EXISTS event_facts (
    seq INTEGER PRIMARY KEY REFERENCES journal(seq), input TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS receipts (
    receipt TEXT PRIMARY KEY, parcel TEXT NOT NULL REFERENCES parcels(id),
    flight TEXT NOT NULL, json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS flight_receipts ON receipts(flight, receipt);
  CREATE TABLE IF NOT EXISTS groups (
    id TEXT PRIMARY KEY, json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS group_journal (
    seq INTEGER PRIMARY KEY, request TEXT NOT NULL UNIQUE,
    digest TEXT NOT NULL, group_id TEXT NOT NULL, action TEXT NOT NULL,
    stamp TEXT NOT NULL, response TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS group_events ON group_journal(group_id, seq DESC);
`;

const permits = {
  register: 'warehouse', revise: 'warehouse', scan: 'warehouse',
  decide: 'customs', inspect: 'security', allocate: 'ramp', release: 'ramp', dispatch: 'ramp',
  bookGroup: 'ramp', groupDispatch: 'ramp'
};

const groupActions = new Set(['bookGroup', 'groupDispatch']);

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

function digest(input) {
  return createHash('sha256').update(JSON.stringify(canonical(input))).digest('hex');
}

export function summary(parcel, version) {
  const load = readiness(parcel);
  const waiting = parcel.stage === 'open' ? load.waiting : parcel.stage;
  const record = {
    id: parcel.id,
    version,
    revision: parcel.revision,
    stage: parcel.stage,
    waiting,
    allocation: parcel.allocation?.flight ?? null,
    receipt: parcel.dispatch?.receipt ?? null,
    discrepancyCount: parcel.scan?.discrepancies.length ?? 0,
    pendingLines: load.pendingLines,
    ...declarationSummary(parcel)
  };
  if (parcel.allocation?.group) record.group = parcel.allocation.group;
  return record;
}

function validateCommand(input) {
  object(input, '操作', ['request', 'parcel', 'version', 'role', 'action', 'data']);
  code(input.request, '请求号');
  code(input.parcel, '货箱');
  choice(input.role, '岗位', Object.keys(roles));
  choice(input.action, '操作类型', Object.keys(permits));
  integer(input.version, '工单版本', 0, Number.MAX_SAFE_INTEGER);
  requireFact(input.role === permits[input.action], 'WRONG_ROLE', '该岗位不能提交这项操作');
  return input;
}

function validateShape(input) {
  object(input, '操作', ['request', 'parcel', 'version', 'role', 'action', 'data']);
  code(input.request, '请求号');
  code(input.parcel, '货箱');
  choice(input.role, '岗位', Object.keys(roles));
  choice(input.action, '操作类型', Object.keys(permits));
  integer(input.version, '工单版本', 0, Number.MAX_SAFE_INTEGER);
  requireFact(input.role === permits[input.action], 'WRONG_ROLE', '该岗位不能提交这项操作');
}

export class Ledger {
  constructor(path, clock = () => new Date()) {
    this.database = new DatabaseSync(path);
    this.database.exec(tables);
    this.clock = clock;
  }

  close() {
    this.database.close();
  }

  versioned(id) {
    return this.database.prepare('SELECT id,version,json FROM parcels WHERE id=?').get(id);
  }

  epoch() {
    return this.database.prepare('SELECT COALESCE(MAX(seq),0) value FROM journal').get().value;
  }

  flightParcels(flight) {
    return this.database.prepare('SELECT json FROM parcels WHERE flight=?').all(flight)
      .map(row => JSON.parse(row.json));
  }

  allGroups() {
    return this.database.prepare('SELECT json FROM groups').all().map(row => JSON.parse(row.json));
  }

  groupRow(id) {
    const row = this.database.prepare('SELECT json FROM groups WHERE id=?').get(code(id, '团组单号'));
    return row ? JSON.parse(row.json) : null;
  }

  liveGroupIds(now) {
    return new Set(this.allGroups()
      .filter(group => group.stage === 'active' && Date.parse(group.deadline) >= Date.parse(now))
      .map(group => group.id));
  }

  settleExpired(now) {
    const stale = expiredGroups(this.allGroups(), now);
    if (!stale.length) return;
    for (const group of stale) {
      for (const member of group.members) {
        const row = this.versioned(member.parcel);
        const parcel = JSON.parse(row.json);
        if (parcel.stage === 'allocated' && parcel.allocation?.group === group.id) {
          this.upsertParcel({ ...parcel, stage: 'open', allocation: null }, row.version);
        }
      }
      this.database.prepare('UPDATE groups SET json=? WHERE id=?')
        .run(JSON.stringify({ ...group, stage: 'expired', settledAt: now }), group.id);
    }
  }

  // Clock-driven expiry commits on its own so a later command rollback cannot
  // resurrect capacity already returned to the flight pool.
  settleOutside(now) {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      this.settleExpired(now);
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  groupEpoch() {
    return this.database.prepare('SELECT COALESCE(MAX(seq),0) value FROM group_journal').get().value;
  }

  upsertParcel(parcel, currentVersion) {
    const version = currentVersion + 1;
    const record = summary(parcel, version);
    this.database.prepare(`
      INSERT INTO parcels(id,version,stage,waiting,flight,json) VALUES (?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET version=excluded.version, stage=excluded.stage,
        waiting=excluded.waiting, flight=excluded.flight, json=excluded.json
    `).run(parcel.id, version, parcel.stage, record.waiting, record.allocation, JSON.stringify(parcel));
    return { parcel: record, version };
  }

  decide(current, input, stamp) {
    const { action, data, role } = input;
    switch (action) {
      case 'register': return register(input.parcel, data);
      case 'revise': return revise(current, data);
      case 'scan': return recordScan(current, data, role);
      case 'decide': return decideDeclaration(current, data, role);
      case 'inspect': return inspectParcel(current, data, role);
      case 'allocate': {
        const now = this.clock().toISOString();
        return allocate(current, data, this.flightParcels(data?.flight ?? ''), this.liveGroupIds(now));
      }
      case 'release': return release(current, data);
      case 'dispatch': return dispatch(current, data, role, stamp);
    }
  }

  execute(command) {
    if (groupActions.has(command?.action)) return this.executeGroup(command);
    const input = validateCommand(command);
    const fingerprint = digest(input);
    this.settleOutside(this.clock().toISOString());
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const prior = this.database.prepare('SELECT digest,response FROM journal WHERE request=?').get(input.request);
      if (prior) {
        conflict(prior.digest === fingerprint, 'REQUEST_REUSED', '请求号已被另一项操作使用');
        this.database.exec('COMMIT');
        return { ...JSON.parse(prior.response), replayed: true };
      }

      const row = this.versioned(input.parcel);
      if (input.action === 'register') {
        conflict(!row && input.version === 0, 'ALREADY_REGISTERED', '货箱已存在或登记版本有误');
      } else {
        if (!row) throw notFound('货箱');
        conflict(input.version === row.version, 'STALE_VERSION', '操作前请刷新当前货箱',
          { currentVersion: row.version });
      }

      const stamp = this.clock().toISOString();
      const next = this.decide(row ? JSON.parse(row.json) : null, input, stamp);
      const version = (row?.version ?? 0) + 1;
      const record = summary(next, version);
      this.database.prepare(`
        INSERT INTO parcels(id,version,stage,waiting,flight,json) VALUES (?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET version=excluded.version, stage=excluded.stage,
          waiting=excluded.waiting, flight=excluded.flight, json=excluded.json
      `).run(next.id, version, next.stage, record.waiting, record.allocation, JSON.stringify(next));

      if (input.action === 'dispatch') this.saveReceipt(next);
      const response = { parcel: record, stamp };
      const logged = this.database.prepare(`
        INSERT INTO journal(request,digest,parcel,version,role,action,stamp,response)
        VALUES (?,?,?,?,?,?,?,?)
      `).run(input.request, fingerprint, next.id, version, input.role, input.action, stamp, JSON.stringify(response));
      this.database.prepare('INSERT INTO event_facts(seq,input) VALUES (?,?)')
        .run(logged.lastInsertRowid, JSON.stringify(input.data));
      this.database.exec('COMMIT');
      return { ...response, replayed: false };
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  executeGroup(command) {
    validateShape(command);
    const input = command;
    // The anchor version is an optimistic lock, not part of the idempotent
    // payload: a weak-network retry may still carry the version seen before
    // the first attempt advanced the member's parcel.
    const fingerprint = digest({
      request: input.request, parcel: input.parcel, role: input.role,
      action: input.action, data: input.data
    });
    const now = this.clock().toISOString();
    this.settleOutside(now);
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const prior = this.database.prepare('SELECT digest,response FROM group_journal WHERE request=?')
        .get(input.request);
      if (prior) {
        conflict(prior.digest === fingerprint, 'REQUEST_REUSED', '请求号已被另一项操作使用');
        this.database.exec('COMMIT');
        return { ...JSON.parse(prior.response), replayed: true };
      }

      const rows = new Map(this.database.prepare('SELECT id,version,json FROM parcels').all()
        .map(row => [row.id, row]));
      const stamp = now;
      let result;
      if (input.action === 'bookGroup') {
        const existing = this.groupRow(input.data?.group ?? '');
        conflict(!existing || existing.stage !== 'active', 'GROUP_EXISTS', '团组单号已存在有效订舱');
        const flight = input.data?.flight ?? '';
        result = bookGroup(input.data, new Map([...rows].map(([id, row]) => [id, JSON.parse(row.json)])),
          this.flightParcels(flight), this.liveGroupIds(now), now);
      } else {
        const group = this.groupRow(input.data?.group ?? '');
        requireFact(group, 'UNKNOWN_GROUP', '团组承诺不存在或已清理');
        result = handGroup(group, input.data,
          new Map([...rows].map(([id, row]) => [id, JSON.parse(row.json)])), input.role, now);
      }

      // The anchor exists for real commands; replay requests may reference a box
      // whose later state changed, and they are answered before this check.
      const anchor = this.versioned(input.parcel);
      if (!anchor) throw notFound('货箱');
      conflict(input.version === anchor.version, 'STALE_VERSION', '操作前请刷新当前货箱',
        { currentVersion: anchor.version });

      const records = [];
      for (const [id, parcel] of result.updates) {
        records.push(this.upsertParcel(parcel, rows.get(id).version));
      }
      this.database.prepare('INSERT INTO groups(id,json) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json')
        .run(result.group.id, JSON.stringify(result.group));
      for (const parcel of result.updates.values()) {
        if (parcel.dispatch) this.saveReceipt(parcel);
      }

      const response = {
        group: this.groupView(result.group),
        parcels: records.map(record => record.parcel),
        stamp
      };
      this.database.prepare(`
        INSERT INTO group_journal(request,digest,group_id,action,stamp,response)
        VALUES (?,?,?,?,?,?)
      `).run(input.request, fingerprint, result.group.id, input.action, stamp, JSON.stringify(response));
      this.database.exec('COMMIT');
      return { ...response, replayed: false };
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  saveReceipt(parcel) {
    const receipt = frozenHandoff(parcel);
    const exists = this.database.prepare('SELECT parcel FROM receipts WHERE receipt=?').get(receipt.receipt);
    conflict(!exists, 'RECEIPT_REUSED', '此承运回执已用于另一货箱');
    this.database.prepare('INSERT INTO receipts(receipt,parcel,flight,json) VALUES (?,?,?,?)')
      .run(receipt.receipt, parcel.id, receipt.flight, JSON.stringify(receipt));
  }

  groupView(group) {
    const members = group.members.map(member => {
      const row = this.versioned(member.parcel);
      const parcel = row ? JSON.parse(row.json) : null;
      return {
        parcel: member.parcel,
        grams: member.grams,
        handling: member.handling,
        stage: parcel?.stage ?? 'open',
        receipt: parcel?.dispatch?.receipt ?? null,
        version: row?.version ?? 0
      };
    });
    return {
      id: group.id,
      flight: group.flight,
      deadline: group.deadline,
      stage: group.stage,
      settledAt: group.settledAt ?? null,
      members
    };
  }

  groupList() {
    const now = this.clock().toISOString();
    this.settleOutside(now);
    return this.allGroups().sort((left, right) => left.id.localeCompare(right.id, 'en'))
      .map(group => this.groupView(group));
  }

  groupDetail(rawId) {
    const id = code(rawId, '团组单号');
    this.settleOutside(this.clock().toISOString());
    const group = this.groupRow(id);
    if (!group) throw notFound('团组承诺');
    const events = this.database.prepare(`
      SELECT seq,action,stamp FROM group_journal WHERE group_id=? ORDER BY seq DESC LIMIT 16
    `).all(id).map(row => ({ ...row }));
    return { ...this.groupView(group), events };
  }

  page(options = {}) {
    const { waiting = '', after = '', epoch = undefined, limit = 12 } = options;
    integer(limit, '每页容量', 1, 25);
    if (after) code(after, '翻页位置');
    if (waiting) choice(waiting, '待办范围',
      ['scan', 'discrepancy', 'customs', 'security', 'ramp', 'allocated', 'dispatched']);
    this.settleOutside(this.clock().toISOString());
    this.database.exec('BEGIN');
    try {
      const current = this.epoch();
      conflict(!after || epoch === current, 'PAGE_CHANGED', '工作队列有变化，请返回第一页', { current });
      const sql = waiting
        ? 'SELECT id,version,json FROM parcels WHERE waiting=? AND id>? ORDER BY id LIMIT ?'
        : 'SELECT id,version,json FROM parcels WHERE id>? ORDER BY id LIMIT ?';
      const args = waiting ? [waiting, after, limit + 1] : [after, limit + 1];
      const rows = this.database.prepare(sql).all(...args);
      const records = rows.slice(0, limit).map(row => summary(JSON.parse(row.json), row.version));
      const counts = this.database.prepare('SELECT waiting,COUNT(*) quantity FROM parcels GROUP BY waiting')
        .all().map(row => ({ ...row }));
      this.database.exec('COMMIT');
      return { epoch: current, next: rows.length > limit ? records.at(-1).id : null, records, counts };
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  detail(id) {
    const row = this.versioned(code(id, '货箱'));
    if (!row) throw notFound('货箱');
    this.settleOutside(this.clock().toISOString());
    const current = this.versioned(id);
    const parcel = JSON.parse(current.json);
    return { ...parcel, version: current.version, readiness: readiness(parcel) };
  }

  history(id, before = Number.MAX_SAFE_INTEGER) {
    this.detail(id);
    integer(before, '历史位置', 1, Number.MAX_SAFE_INTEGER);
    const rows = this.database.prepare(`
      SELECT seq,version,role,action,stamp FROM journal
      WHERE parcel=? AND seq<? ORDER BY seq DESC LIMIT 16
    `).all(id, before).map(row => ({ ...row }));
    const events = rows.slice(0, 15);
    return { events, next: rows.length > 15 ? events.at(-1).seq : null };
  }

  historyFact(id, sequence) {
    this.detail(id);
    integer(sequence, '操作序号', 1, Number.MAX_SAFE_INTEGER);
    const event = this.database.prepare(`
      SELECT j.seq,j.role,j.action,j.stamp,j.version,j.response,f.input
      FROM journal j JOIN event_facts f ON f.seq=j.seq WHERE j.parcel=? AND j.seq=?
    `).get(id, sequence);
    if (!event) throw notFound('操作依据');
    const { input, response, ...metadata } = event;
    return { ...metadata, evidence: JSON.parse(input), result: JSON.parse(response).parcel };
  }

  flights() {
    const now = this.clock().toISOString();
    this.settleOutside(now);
    const live = this.liveGroupIds(now);
    return flightCatalog.map(flight => ({
      ...flight,
      ...flightUsage(this.flightParcels(flight.id), live)
    }));
  }

  receipt(rawId) {
    const id = code(rawId, '承运回执');
    const row = this.database.prepare('SELECT json FROM receipts WHERE receipt=?').get(id);
    if (!row) throw notFound('承运回执');
    return JSON.parse(row.json);
  }

  manifest(id, { after = '', cutoff, limit = 16 } = {}) {
    const flight = flightCatalog.find(candidate => candidate.id === code(id, '航班'));
    if (!flight) throw notFound('航班');
    if (after) {
      code(after, '交接单位置');
      requireFact(cutoff !== undefined, 'MANIFEST_TOKEN', '翻页须使用原单据清单截点');
    }
    integer(limit, '每页容量', 1, 25);
    const latest = this.manifestCutoff();
    const snapshot = cutoff === undefined ? latest : integer(cutoff, '清单截点', 0, latest);
    const rows = this.database.prepare(`
      SELECT receipt,parcel,json FROM receipts
      WHERE flight=? AND receipt>? AND rowid<=?
      ORDER BY receipt LIMIT ?
    `).all(flight.id, after, snapshot, limit + 1);
    const records = rows.slice(0, limit).map(record => {
      const data = JSON.parse(record.json);
      return {
        receipt: record.receipt,
        parcel: record.parcel,
        grams: data.grams,
        occurredAt: data.occurredAt,
        handling: data.handling
      };
    });
    return { flight: flight.id, cutoff: snapshot, records, next: rows.length > limit ? records.at(-1).receipt : null };
  }

  manifestCutoff() {
    return this.database.prepare('SELECT COALESCE(MAX(rowid),0) checkpoint FROM receipts').get().checkpoint;
  }
}
