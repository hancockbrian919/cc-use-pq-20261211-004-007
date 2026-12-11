import { actionForm, facts, node, resultChoices, reason } from '../components.js';

const screeningMethods = [['xray', '通道判图'], ['manual', '人工复查']];

export function render(parcel, context) {
  const panel = node('div');
  const controlled = parcel.items.some(item => item.handling === 'controlled');
  panel.append(node('h3', '整箱航空安检'),
    node('p', controlled ? '受限货 · 须人工复查' : '普通货 · 支持通道判图或人工复查', 'note'));
  if (parcel.inspection) {
    const { method, outcome, reason: evidence } = parcel.inspection;
    panel.append(facts([
      screeningMethods.find(choice => choice[0] === method)[1],
      (outcome === 'pass' ? '通过' : '待复查') + ' · ' + evidence
    ]));
  }
  if (parcel.stage !== 'open') return panel;
  if (!parcel.scan || parcel.scan.discrepancies.length) {
    panel.append(node('p', '先由仓内核对岗位提交一致的实扫记录。', 'note'));
    return panel;
  }
  panel.append(actionForm('保存安检', [
    { name: 'method', label: '安检方式', options: screeningMethods, initial: controlled ? 'manual' : 'xray' },
    { name: 'outcome', label: '安检结论', options: resultChoices, initial: 'pass' },
    reason('安检依据')
  ], form => context.submit('inspect', form)));
  return panel;
}
