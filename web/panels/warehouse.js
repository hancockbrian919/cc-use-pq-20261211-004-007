import { actionForm, facts, node } from '../components.js';

const seal = initial => ({ name: 'seal', label: '封签编码', initial });
const items = initial => ({
  name: 'items', label: '申报清单 JSON', initial, type: 'textarea',
  help: ' 填写 id、label、units、grams、regime、handling。申报口径为 rebate 或 standard，装载类别为 general 或 controlled。'
});

function dataForDeclaration(form) {
  return { seal: form.seal, items: JSON.parse(form.items) };
}

export function registration(submit) {
  const data = [
    { id: 'LIST-1', label: '合成品名', units: 1, grams: 1000, regime: 'standard', handling: 'general' }
  ];
  return actionForm('登记新货箱', [
    { name: 'id', label: '货箱编码' },
    seal(''),
    items(JSON.stringify(data, null, 2))
  ], form => submit(form.id, dataForDeclaration(form)));
}

export function render(parcel, context) {
  const panel = node('div');
  panel.append(node('h3', '清单和封签'), node('p', '当前封签 ' + parcel.seal, 'meta'));
  panel.append(facts(parcel.items.map(item =>
    item.id + ' · ' + item.label + ' · ' + item.units + ' 件 · 单件 ' + item.grams + ' g · '
      + (item.regime === 'rebate' ? '退税申报' : '普通申报'))));
  if (parcel.scan?.discrepancies.length) {
    panel.append(node('p', '实扫差异', 'danger'), facts(parcel.scan.discrepancies.map(entry =>
      (entry.field === 'grams' ? '总克重' : entry.id) + ' · 应有 ' + entry.expected + ' · 实扫 ' + entry.measured)));
  } else if (parcel.scan) {
    panel.append(node('p', '实扫一致 · 总克重 ' + parcel.scan.grams + ' g', 'meta'));
  }
  if (parcel.stage !== 'open') return panel;
  const counts = parcel.items.map(item => ({
    name: 'count-' + item.id, label: item.id + ' 实扫件数', type: 'number',
    initial: parcel.scan?.counts.find(row => row.id === item.id)?.units ?? ''
  }));
  panel.append(actionForm('记录实扫', [
    seal(parcel.seal),
    { name: 'grams', label: '实测总克重', type: 'number', initial: parcel.scan?.grams ?? '' },
    ...counts
  ], form => context.submit('scan', {
    seal: form.seal,
    grams: Number(form.grams),
    counts: parcel.items.map(item => ({ id: item.id, units: Number(form['count-' + item.id]) }))
  })));
  panel.append(actionForm('更正申报', [
    seal(''), items(JSON.stringify(parcel.items, null, 2)), { name: 'reason', label: '更正依据' }
  ], form => context.submit('revise', { ...dataForDeclaration(form), reason: form.reason })));
  return panel;
}
