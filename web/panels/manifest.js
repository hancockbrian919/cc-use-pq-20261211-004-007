import { button, field, node } from '../components.js';
import { receiptView } from './ramp.js';

export async function render(context) {
  const flights = await context.request('/api/flights');
  const root = node('div');
  const heading = node('div', undefined, 'section-head');
  heading.append(node('h2', '航班交接单'), button('关闭', context.close));
  const selection = node('div', undefined, 'manifest-selection');
  const choice = field({
    name: 'manifest-flight',
    label: '航班',
    initial: flights[0].id,
    options: flights.map(flight => [flight.id, flight.id + ' · ' + flight.gate])
  });
  const list = node('ul', undefined, 'fact-list');
  const notice = node('p', '', 'note');
  notice.setAttribute('role', 'status');
  const preview = node('div', undefined, 'detail');
  preview.hidden = true;
  const select = choice.querySelector('select');
  let view = 0;
  let detailView = 0;
  let current;
  const refresh = button('刷新清单', () => show());
  const next = button('下一页交接单', () => show(current));
  const first = button('返回第一页', () => show({ cutoff: current.cutoff }));
  next.hidden = true;
  first.hidden = true;
  selection.append(choice, refresh);

  function selectReceipt(record) {
    const item = node('li', undefined, 'manifest-row');
    const details = node('small', record.parcel + ' · ' + record.grams + ' g', 'meta');
    item.append(button(record.receipt, async () => {
      const turn = view;
      const detailTurn = ++detailView;
      preview.hidden = false;
      preview.replaceChildren(node('p', '正在读取回执', 'note'));
      try {
        const receipt = await context.request('/api/receipts/' + record.receipt);
        if (turn === view && detailTurn === detailView) preview.replaceChildren(receiptView(receipt));
      } catch (error) {
        if (turn === view && detailTurn === detailView) {
          preview.replaceChildren(node('p', error.message, 'danger'));
        }
      }
    }), details);
    return item;
  }

  async function show(page) {
    const turn = ++view;
    const query = new URLSearchParams();
    const flight = select.value;
    if (page) query.set('cutoff', page.cutoff);
    if (page?.next) query.set('after', page.next);
    next.disabled = true;
    first.disabled = true;
    preview.hidden = true;
    list.replaceChildren();
    notice.classList.remove('danger');
    notice.textContent = '正在读取航班交接单';
    try {
      const data = await context.request('/api/flights/' + flight + '/receipts?' + query);
      if (turn !== view) return;
      current = data;
      list.replaceChildren(...data.records.map(selectReceipt));
      next.hidden = !data.next;
      first.hidden = !page?.next;
      notice.textContent = data.records.length ? '本页 ' + data.records.length + ' 份回执' : '此航班还没有交接回执';
    } catch (error) {
      if (turn !== view) return;
      current = undefined;
      next.hidden = true;
      first.hidden = true;
      notice.textContent = error.message;
      notice.classList.add('danger');
    } finally {
      if (turn === view) {
        next.disabled = false;
        first.disabled = false;
      }
    }
  }

  select.addEventListener('change', () => show());
  root.append(heading, selection, notice, list, next, first, preview);
  await show();
  return root;
}
