import { code, integer, text, object, conflict, requireFact, requireOpen } from './terms.js';
import { declarationSummary } from './declarations.js';
import { requireCleared } from './checkpoint.js';

export const flightCatalog = Object.freeze([
  Object.freeze({ id: 'ZX-610', gate: '东侧 1', allowance: 18000, controlledAllowance: 5000 }),
  Object.freeze({ id: 'ZX-612', gate: '东侧 2', allowance: 12000, controlledAllowance: 0 }),
  Object.freeze({ id: 'ZX-615', gate: '南侧 1', allowance: 25000, controlledAllowance: 10000 })
]);

export function flightUsage(parcels, liveGroupIds = null) {
  const total = { grams: 0, controlledGrams: 0, reserved: 0, handedOver: 0 };
  for (const parcel of parcels) {
    // Expired groups return only their undelivered reservations; frozen
    // handoffs keep their real flight load and must stay in the totals.
    if (liveGroupIds && parcel.stage !== 'dispatched' && parcel.allocation?.group
      && !liveGroupIds.has(parcel.allocation.group)) continue;
    total.grams += parcel.allocation.grams;
    if (parcel.allocation.handling === 'controlled') total.controlledGrams += parcel.allocation.grams;
    if (parcel.stage === 'dispatched') total.handedOver += 1;
    else total.reserved += 1;
  }
  return total;
}

export function flightById(id) {
  const flight = flightCatalog.find(option => option.id === code(id, '航班'));
  requireFact(flight, 'UNKNOWN_FLIGHT', '前置货站未开放该航班');
  return flight;
}

export function allocate(parcel, input, currentParcels, liveGroupIds = null) {
  requireOpen(parcel);
  requireCleared(parcel);
  object(input, '预留', ['flight']);
  const flight = flightById(input.flight);
  const allocated = flightUsage(currentParcels, liveGroupIds);
  const grams = parcel.scan.grams;
  const handling = declarationSummary(parcel).handling;

  conflict(allocated.grams + grams <= flight.allowance,
    'OVER_CAPACITY', '航班总额度不足', { available: flight.allowance - allocated.grams, required: grams });
  const restricted = handling === 'controlled' ? grams : 0;
  conflict(allocated.controlledGrams + restricted <= flight.controlledAllowance,
    'OVER_CONTROLLED_CAPACITY', '当前航班受限货额度不足',
    { available: flight.controlledAllowance - allocated.controlledGrams, required: restricted });

  return {
    ...parcel,
    stage: 'allocated',
    allocation: { flight: flight.id, grams, handling, revision: parcel.revision, seal: parcel.seal }
  };
}

export function release(parcel, input) {
  conflict(parcel.stage === 'allocated', 'NOT_RESERVED', '只有尚未交接的预留可以解除');
  conflict(!parcel.allocation.group, 'GROUP_PARCEL', '团组成员的预留须随团组承诺兑现或到期退还');
  object(input, '解除预留', ['reason']);
  return { ...parcel, stage: 'open', allocation: null, releaseReason: text(input.reason, '解除依据') };
}

export function dispatch(parcel, input, actor, occurredAt) {
  conflict(parcel.stage === 'allocated', 'NOT_RESERVED', '须预留航班才可交接');
  conflict(!parcel.allocation.group, 'GROUP_PARCEL', '团组成员须凭团组单号办理团组交接');
  requireCleared(parcel);
  object(input, '装载交接', ['seal', 'flight', 'receipt']);
  const seal = code(input.seal, '交接封签');
  const flight = flightById(input.flight);
  const receipt = code(input.receipt, '承运回执');
  conflict(seal === parcel.allocation.seal, 'SEAL_MISMATCH', '交接封签与装载预留不符');
  conflict(flight.id === parcel.allocation.flight, 'FLIGHT_MISMATCH', '交接航班与预留航班不符');
  return {
    ...parcel,
    stage: 'dispatched',
    dispatch: {
      receipt,
      occurredAt,
      actor,
      seal,
      flight: flight.id,
      revision: parcel.revision
    }
  };
}

export function frozenHandoff(parcel) {
  const { dispatch: signed, scan, items, decisions, inspection, allocation } = parcel;
  return {
    receipt: signed.receipt,
    parcelId: parcel.id,
    flight: signed.flight,
    group: signed.group ?? null,
    seal: signed.seal,
    occurredAt: signed.occurredAt,
    signedBy: signed.actor,
    revision: signed.revision,
    grams: allocation.grams,
    handling: allocation.handling,
    lines: items.map(item => ({ ...item, checked: decisions[item.id] })),
    scan,
    inspection
  };
}
