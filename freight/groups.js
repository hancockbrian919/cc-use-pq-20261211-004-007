import { code, object, conflict, requireFact } from './terms.js';
import { flightById, flightUsage } from './ramp.js';
import { requireCleared } from './checkpoint.js';
import { declarationSummary } from './declarations.js';

const maxMembers = 12;

export function deadlineText(value, label = '兑现截止时点') {
  requireFact(typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?Z$/.test(value),
    'INVALID_TEXT', label + '须为带 Z 的 UTC 时点');
  const time = Date.parse(value);
  requireFact(Number.isFinite(time), 'INVALID_TEXT', label + '不是有效时点');
  return new Date(time).toISOString();
}

export function memberWeight(parcel) {
  return parcel.scan?.grams
    ?? parcel.items.reduce((sum, item) => sum + item.units * item.grams, 0);
}

export function bookGroup(input, rows, flightParcels, liveGroupIds, now) {
  object(input, '团组订舱', ['group', 'flight', 'deadline', 'members']);
  const id = code(input.group, '团组单号');
  const flight = flightById(input.flight);
  const deadline = deadlineText(input.deadline);
  requireFact(Date.parse(deadline) > Date.parse(now),
    'DEADLINE_PASSED', '兑现截止时点须晚于当前时点');
  requireFact(Array.isArray(input.members) && input.members.length >= 1 && input.members.length <= maxMembers,
    'MEMBER_COUNT', '团组须包含 1 至 ' + maxMembers + ' 个成员货箱');

  const memberIds = [];
  for (const entry of input.members) {
    const member = code(entry, '团组成员');
    requireFact(!memberIds.includes(member), 'DUPLICATE_MEMBER', '团组成员不能重复', { member });
    const parcel = rows.get(member);
    requireFact(parcel, 'UNKNOWN_MEMBER', '团组成员须为站内已登记货箱', { member });
    conflict(parcel.stage === 'open', 'MEMBER_NOT_OPEN',
      '成员已交接或存在有效预留，不能加入团组', { member, stage: parcel.stage });
    requireFact(!parcel.allocation?.group, 'MEMBER_BOOKED', '成员已加入其他有效团组承诺', { member });
    memberIds.push(member);
  }

  const used = flightUsage(flightParcels, liveGroupIds);
  let grams = 0;
  let controlledGrams = 0;
  const members = memberIds.map(member => {
    const parcel = rows.get(member);
    const weight = memberWeight(parcel);
    const handling = declarationSummary(parcel).handling;
    grams += weight;
    if (handling === 'controlled') controlledGrams += weight;
    return { parcel: member, grams: weight, handling };
  });
  conflict(used.grams + grams <= flight.allowance, 'OVER_CAPACITY',
    '航班总额度不足以锁入团组承诺',
    { available: flight.allowance - used.grams, required: grams });
  conflict(used.controlledGrams + controlledGrams <= flight.controlledAllowance,
    'OVER_CONTROLLED_CAPACITY', '当前航班受限货额度不足以锁入团组承诺',
    { available: flight.controlledAllowance - used.controlledGrams, required: controlledGrams });

  const updates = new Map();
  for (const member of members) {
    const parcel = rows.get(member.parcel);
    updates.set(member.parcel, {
      ...parcel,
      stage: 'allocated',
      allocation: {
        flight: flight.id,
        grams: member.grams,
        handling: member.handling,
        group: id,
        seal: parcel.seal,
        revision: parcel.revision
      }
    });
  }
  return { group: { id, flight: flight.id, deadline, stage: 'active', members, createdAt: now }, updates };
}

export function handGroup(group, input, rows, actor, now) {
  conflict(group.stage === 'active', 'GROUP_CLOSED', '团组承诺已结束，不能再办理团组交接');
  requireFact(Date.parse(now) <= Date.parse(group.deadline),
    'GROUP_EXPIRED', '已超过兑现截止时点，团组承诺失效');
  object(input, '团组交接', ['group', 'handoffs']);
  requireFact(input.group === group.id, 'GROUP_MISMATCH', '交接团组单号与预留不符');
  requireFact(Array.isArray(input.handoffs) && input.handoffs.length >= 1
    && input.handoffs.length <= maxMembers, 'HANDOFF_COUNT', '一次团组交接须包含 1 至 ' + maxMembers + ' 个成员');

  const byId = new Map(group.members.map(member => [member.parcel, member]));
  const picked = new Set();
  const receipts = new Set();
  const updates = new Map();
  for (const handoff of input.handoffs) {
    object(handoff, '成员交接', ['parcel', 'seal', 'receipt']);
    const id = code(handoff.parcel, '成员货箱');
    const seal = code(handoff.seal, '交接封签');
    const receipt = code(handoff.receipt, '承运回执');
    requireFact(byId.has(id), 'NOT_GROUP_MEMBER', '货箱不属于本次团组承诺', { parcel: id });
    requireFact(!picked.has(id), 'DUPLICATE_MEMBER', '同一成员不能在一次交接中重复出现', { parcel: id });
    requireFact(!receipts.has(receipt), 'DUPLICATE_RECEIPT', '本次交接的承运回执必须唯一', { receipt });
    picked.add(id);
    receipts.add(receipt);

    const parcel = rows.get(id);
    conflict(parcel.stage === 'allocated' && parcel.allocation?.group === group.id,
      'NOT_RESERVED', '成员已交接或不再持有团组预留', { parcel: id, stage: parcel.stage });
    conflict(seal === parcel.allocation.seal, 'SEAL_MISMATCH',
      '交接封签与团组预留封签不符', { parcel: id });
    requireCleared(parcel);
    updates.set(id, {
      ...parcel,
      stage: 'dispatched',
      dispatch: {
        receipt,
        occurredAt: now,
        actor,
        seal,
        flight: group.flight,
        group: group.id,
        revision: parcel.revision
      }
    });
  }

  const outstanding = group.members.some(member => !picked.has(member.parcel)
    && rows.get(member.parcel).stage === 'allocated');
  return { group: { ...group, stage: outstanding ? 'active' : 'completed' }, updates };
}

export function expiredGroups(groups, now) {
  const time = Date.parse(now);
  return groups.filter(group => group.stage === 'active' && Date.parse(group.deadline) < time);
}
