export class FreightError extends Error {
  constructor(code, message, status = 422, facts = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.facts = facts;
  }
}

export function requireFact(condition, code, message, facts = {}) {
  if (!condition) throw new FreightError(code, message, 422, facts);
}

export function conflict(condition, code, message, facts = {}) {
  if (!condition) throw new FreightError(code, message, 409, facts);
}

export function code(value, label) {
  requireFact(typeof value === 'string' && /^[A-Z][A-Z0-9-]{1,27}$/.test(value),
    'INVALID_CODE', label + '格式不正确');
  return value;
}

export function text(value, label, max = 160) {
  requireFact(typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max
    && !/[\u0000-\u001f\u007f]/.test(value), 'INVALID_TEXT', label + '不能为空、超长或含控制字符');
  return value.trim();
}

export function integer(value, label, min, max) {
  requireFact(Number.isSafeInteger(value) && value >= min && value <= max,
    'INVALID_NUMBER', label + '不在允许范围内', { min, max });
  return value;
}

export function choice(value, label, allowed) {
  requireFact(allowed.includes(value), 'INVALID_CHOICE', label + '超出选项范围', { allowed });
  return value;
}

export function object(value, label, fields, optional = []) {
  requireFact(value && typeof value === 'object' && !Array.isArray(value),
    'INVALID_RECORD', label + '需要对象');
  const keys = Object.keys(value);
  requireFact(fields.every(key => Object.hasOwn(value, key))
    && keys.every(key => fields.includes(key) || optional.includes(key)),
  'INVALID_FIELDS', label + '字段不符合约定', { required: fields, optional });
  return value;
}

export function requireOpen(parcel, label = '须先解除预留，且已交接货物不可改动') {
  conflict(parcel.stage === 'open', 'PARCEL_LOCKED', label, { stage: parcel.stage });
}

// Group members keep their promise seat while later inspection seats finish their work.
export function requireWorkable(parcel) {
  conflict(parcel.stage === 'open'
    || (parcel.stage === 'allocated' && Boolean(parcel.allocation.group)),
    'PARCEL_LOCKED', '须先解除预留，且已交接货物不可改动', { stage: parcel.stage });
}

export function notFound(label) {
  return new FreightError('NOT_FOUND', label + '不存在', 404);
}

export const roles = Object.freeze({
  warehouse: '仓内核对',
  customs: '清单查验',
  security: '航空安检',
  ramp: '装载交接'
});

export const cargoClasses = ['general', 'controlled'];
