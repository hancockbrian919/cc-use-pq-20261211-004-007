import { code, integer, text, object, choice, conflict, requireFact, requireOpen, requireWorkable, cargoClasses } from './terms.js';

const itemFields = ['id', 'label', 'units', 'grams', 'regime', 'handling'];

function canonicalItem(row) {
  object(row, '清单', itemFields);
  return {
    id: code(row.id, '清单号'),
    label: text(row.label, '品名', 60),
    units: integer(row.units, '件数', 1, 9999),
    grams: integer(row.grams, '单件克重', 1, 500000),
    regime: choice(row.regime, '申报口径', ['rebate', 'standard']),
    handling: choice(row.handling, '装载类别', cargoClasses)
  };
}

export function declarations(value) {
  requireFact(Array.isArray(value) && value.length >= 1 && value.length <= 24,
    'DECLARATION_COUNT', '每箱登记1至24份清单');
  const rows = value.map(canonicalItem);
  requireFact(new Set(rows.map(row => row.id)).size === rows.length,
    'DUPLICATE_DECLARATION', '同一货箱的清单号必须唯一');
  const grams = rows.reduce((sum, row) => sum + row.units * row.grams, 0);
  integer(grams, '申报总克重', 1, 1000000);
  return rows.sort((left, right) => left.id.localeCompare(right.id, 'en'));
}

export function register(id, input) {
  object(input, '入站登记', ['seal', 'items']);
  return {
    id,
    revision: 1,
    stage: 'open',
    seal: code(input.seal, '封签'),
    items: declarations(input.items),
    scan: null,
    decisions: {},
    inspection: null,
    allocation: null,
    dispatch: null
  };
}

export function revise(parcel, input) {
  requireOpen(parcel);
  object(input, '申报更正', ['seal', 'items', 'reason']);
  const reason = text(input.reason, '更正原因');
  const seal = code(input.seal, '新封签');
  const items = declarations(input.items);
  conflict(seal !== parcel.seal, 'SEAL_REQUIRED', '更正申报时须登记新的实际封签');
  return {
    ...parcel,
    revision: parcel.revision + 1,
    seal,
    items,
    scan: null,
    decisions: {},
    inspection: null,
    revisionReason: reason
  };
}

function measuredCounts(items, counts) {
  requireFact(Array.isArray(counts) && counts.length <= 24, 'INVALID_COUNTS', '实扫件数需要明细数组');
  const known = new Set(items.map(row => row.id));
  const found = new Map();
  for (const entry of counts) {
    object(entry, '实扫明细', ['id', 'units']);
    const id = code(entry.id, '实扫清单号');
    requireFact(known.has(id) && !found.has(id), 'UNKNOWN_OR_DUPLICATE_SCAN',
      '实扫清单必须能唯一映射到当前申报', { id });
    found.set(id, integer(entry.units, '实扫件数', 0, 9999));
  }
  return items.map(row => ({ id: row.id, units: found.get(row.id) ?? 0 }));
}

export function recordScan(parcel, input, actor) {
  requireWorkable(parcel);
  object(input, '复核扫描', ['seal', 'grams', 'counts']);
  const seal = code(input.seal, '扫码封签');
  const grams = integer(input.grams, '实测总克重', 1, 1000000);
  conflict(seal === parcel.seal, 'SEAL_MISMATCH', '实扫封签与本版申报不符');
  const counts = measuredCounts(parcel.items, input.counts);
  const discrepancies = parcel.items.flatMap((row, index) => {
    const measured = counts[index].units;
    return measured === row.units ? [] : [{ id: row.id, expected: row.units, measured }];
  });
  const declaredGrams = parcel.items.reduce((sum, row) => sum + row.grams * row.units, 0);
  const allowance = Math.max(50, Math.floor(declaredGrams / 20));
  if (Math.abs(grams - declaredGrams) > allowance) {
    discrepancies.push({ field: 'grams', expected: declaredGrams, measured: grams, allowance });
  }
  const scan = {
    revision: parcel.revision,
    generation: (parcel.scan?.generation ?? 0) + 1,
    seal,
    grams,
    counts,
    discrepancies,
    actor
  };

  // On each physical scan, approvals are re-established against the new observation.
  return { ...parcel, scan, decisions: {}, inspection: null };
}

export function declarationSummary(parcel) {
  const units = parcel.items.reduce((sum, row) => sum + row.units, 0);
  const regimeCounts = parcel.items.reduce((counts, row) => {
    counts[row.regime] += 1;
    return counts;
  }, { rebate: 0, standard: 0 });
  const handling = parcel.items.some(row => row.handling === 'controlled') ? 'controlled' : 'general';
  return { lines: parcel.items.length, units, regimeCounts, handling };
}
