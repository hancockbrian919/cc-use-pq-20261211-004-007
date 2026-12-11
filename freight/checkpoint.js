import { code, choice, conflict, object, text, requireFact, requireWorkable } from './terms.js';
import { declarationSummary } from './declarations.js';

const outcomes = ['pass', 'hold'];

function scanned(parcel) {
  requireWorkable(parcel);
  conflict(parcel.scan && parcel.scan.discrepancies.length === 0,
    'SCAN_REQUIRED', '须有无差异的当前实扫记录');
}

function evidence(parcel, actor, outcome, reason) {
  return {
    actor,
    outcome,
    reason,
    revision: parcel.revision,
    scan: parcel.scan.generation
  };
}

export function decideDeclaration(parcel, input, actor) {
  scanned(parcel);
  object(input, '清单裁决', ['id', 'outcome', 'reason']);
  const id = code(input.id, '裁决清单号');
  requireFact(parcel.items.some(row => row.id === id), 'UNKNOWN_DECLARATION', '裁决清单不属于本箱');
  const outcome = choice(input.outcome, '清单裁决', outcomes);
  const reason = text(input.reason, '查验依据');
  return {
    ...parcel,
    decisions: { ...parcel.decisions, [id]: evidence(parcel, actor, outcome, reason) }
  };
}

export function inspectParcel(parcel, input, actor) {
  scanned(parcel);
  object(input, '安检', ['method', 'outcome', 'reason']);
  const method = choice(input.method, '安检方式', ['xray', 'manual']);
  const outcome = choice(input.outcome, '安检结论', outcomes);
  const reason = text(input.reason, '安检依据');
  if (outcome === 'pass' && declarationSummary(parcel).handling === 'controlled') {
    requireFact(method === 'manual', 'MANUAL_REQUIRED', '受限货须人工复查才能通过');
  }
  return { ...parcel, inspection: { ...evidence(parcel, actor, outcome, reason), method } };
}

export function readiness(parcel) {
  if (!parcel.scan) return { ready: false, waiting: 'scan', pendingLines: parcel.items.length };
  if (parcel.scan.discrepancies.length) {
    return { ready: false, waiting: 'discrepancy', pendingLines: parcel.items.length };
  }
  const pendingLines = parcel.items.filter(row => parcel.decisions[row.id]?.outcome !== 'pass').length;
  if (pendingLines) return { ready: false, waiting: 'customs', pendingLines };
  if (parcel.inspection?.outcome !== 'pass') return { ready: false, waiting: 'security', pendingLines };
  return { ready: true, waiting: 'ramp', pendingLines };
}

export function requireCleared(parcel) {
  const state = readiness(parcel);
  conflict(state.ready, 'NOT_CLEARED', '货箱的清单及安检均须通过', state);
}
