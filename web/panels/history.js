import { button, node, waitingNames } from '../components.js';

const verbs = {
  register: '登记', revise: '更正申报', scan: '实扫', decide: '清单裁决',
  inspect: '安检', allocate: '预留', release: '解除预留', dispatch: '交接',
  bookGroup: '团组订舱', groupDispatch: '团组交接'
};

const offices = { warehouse: '仓内', customs: '查验', security: '安检', ramp: '装载' };

function operationTitle(event) {
  return '第 ' + event.version + ' 次变更 · ' + offices[event.role] + ' · ' + verbs[event.action];
}

function inputRows(evidence) {
  const titles = {
    seal: '封签', reason: '依据', grams: '实测总克重', flight: '航班', receipt: '承运回执',
    id: '清单号', outcome: '结论', method: '安检方式'
  };
  const rows = [];
  for (const [key, value] of Object.entries(evidence)) {
    if (key === 'items') {
      for (const item of value) {
        rows.push('清单 ' + item.id + ' · ' + item.label + ' · ' + item.units + ' 件 · 单件 ' + item.grams + ' g');
      }
    } else if (key === 'counts') {
      for (const count of value) rows.push('实扫 ' + count.id + ' · ' + count.units + ' 件');
    } else {
      rows.push((titles[key] ?? key) + ' · ' + value);
    }
  }
  return rows;
}

function detailRows(fact) {
  const panel = node('div');
  panel.append(node('h3', operationTitle(fact)),
    node('p', fact.stamp + ' · 当时状态 ' + waitingNames[fact.result.waiting], 'meta'));
  const details = node('ul', undefined, 'fact-list');
  for (const row of inputRows(fact.evidence)) details.append(node('li', row));
  panel.append(details);
  return panel;
}

export async function render(parcel, context) {
  const panel = node('div');
  const rows = node('div');
  const status = node('p', '', 'note');
  const detail = node('div', undefined, 'detail');
  detail.hidden = true;
  let selected = 0;
  const more = button('加载更早的操作', () => page(cursor).catch(error => {
    status.textContent = error.message;
  }));
  let cursor;
  async function page(before) {
    more.disabled = true;
    try {
      const query = before ? '?before=' + before : '';
      const result = await context.request('/api/parcels/' + parcel.id + '/history' + query);
      const items = node('ul', undefined, 'fact-list');
      for (const event of result.events) {
        const item = node('li', undefined, 'manifest-row');
        item.append(button(operationTitle(event), async () => {
          const turn = ++selected;
          detail.hidden = false;
          detail.replaceChildren(node('p', '正在读取操作依据', 'note'));
          try {
            const fact = await context.request('/api/parcels/' + parcel.id + '/history/' + event.seq);
            if (turn === selected) detail.replaceChildren(detailRows(fact));
          } catch (error) {
            if (turn === selected) detail.replaceChildren(node('p', error.message, 'danger'));
          }
        }), node('small', event.stamp, 'meta'));
        items.append(item);
      }
      rows.append(items);
      cursor = result.next;
      more.hidden = !cursor;
      status.textContent = result.events.length ? '' : '没有更多记录';
    } finally {
      more.disabled = false;
    }
  }

  panel.append(node('h3', '货箱操作历史'), rows, status, more, detail);
  await page();
  return panel;
}
