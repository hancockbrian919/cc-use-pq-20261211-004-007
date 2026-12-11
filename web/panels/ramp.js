import { actionForm, facts, node, reason } from '../components.js';

export function receiptView(receipt) {
  const panel = node('div');
  panel.append(node('h3', '已冻结的承运回执'),
    facts([
      '回执 ' + receipt.receipt,
      '航班 ' + receipt.flight + ' · 封签 ' + receipt.seal,
      ...(receipt.group ? ['团组单号 ' + receipt.group] : []),
      '申报第 ' + receipt.revision + ' 版 · ' + receipt.grams + ' g',
      '交接时点 ' + receipt.occurredAt,
      ...receipt.lines.map(line => line.id + ' · ' + line.label + ' · ' + line.units + ' 件 · ' + line.checked.reason),
      '安检依据 ' + receipt.inspection.reason
    ]));
  return panel;
}

export async function render(parcel, context) {
  if (parcel.dispatch) return receiptView(await context.request('/api/receipts/' + parcel.dispatch.receipt));
  const panel = node('div');
  panel.append(node('h3', '航班额度与装载'));
  if (parcel.allocation) {
    const { seal, flight, group } = parcel.allocation;
    panel.append(node('p', '已预留 ' + flight + ' · ' + parcel.allocation.grams + ' g'
      + (group ? ' · 团组 ' + group : '')));
    if (group) {
      panel.append(node('p', '团组成员不能单独解除预留或交接，请在“团组订舱”中凭团组单号办理子集交接；截止后未兑现份额自动退回航班可用池。', 'note'));
      return panel;
    }
    panel.append(actionForm('确认交接', [
      { name: 'seal', label: '交接封签', initial: seal },
      { name: 'receipt', label: '承运回执编码' }
    ], form => context.submit('dispatch', { ...form, flight })));
    panel.append(actionForm('解除预留', [reason('解除依据')], form => context.submit('release', form)));
    return panel;
  }
  const flights = await context.request('/api/flights');
  panel.append(facts(flights.map(flight => flight.id + ' · ' + flight.gate
    + ' · 剩余 ' + (flight.allowance - flight.grams) + ' g · 受限额度 '
    + (flight.controlledAllowance - flight.controlledGrams) + ' g')));
  if (!parcel.readiness.ready) {
    panel.append(node('p', '等待全部清单查验和整箱安检通过。', 'note'));
    return panel;
  }
  panel.append(actionForm('预留航班', [{
    name: 'flight', label: '装载航班',
    options: flights.map(flight => [flight.id, flight.id + ' · ' + flight.gate]), initial: flights[0].id
  }], form => context.submit('allocate', form)));
  return panel;
}
