import { actionForm, facts, node, resultChoices, reason } from '../components.js';

export function render(parcel, context) {
  const panel = node('div');
  panel.append(node('h3', '逐份清单查验'), facts(parcel.items.map(item => {
    const decision = parcel.decisions[item.id];
    const result = decision ? (decision.outcome === 'pass' ? '通过' : '待复查') + ' · ' + decision.reason : '未裁决';
    return item.id + ' · ' + item.label + ' · ' + result;
  })));
  if (parcel.stage !== 'open') return panel;
  if (!parcel.scan || parcel.scan.discrepancies.length) {
    panel.append(node('p', '先由仓内核对岗位提交一致的实扫记录。', 'note'));
    return panel;
  }
  panel.append(actionForm('保存清单裁决', [
    { name: 'id', label: '查验清单', options: parcel.items.map(item => [item.id, item.id]), initial: parcel.items[0].id },
    { name: 'outcome', label: '裁决', options: resultChoices, initial: 'pass' },
    reason('查验依据')
  ], form => context.submit('decide', form)));
  return panel;
}
