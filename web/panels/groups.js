import { button, facts, field, node } from '../components.js';

const stages = { active: '承诺有效', completed: '全部兑现', expired: '已过期' };
const mStage = s => s === 'dispatched' ? '已交接' : s === 'allocated' ? '待交接' : '未到位';
const poolLine = f => f.id + ' · ' + f.gate + ' · 剩 ' + (f.allowance - f.grams)
  + 'g · 受限剩 ' + (f.controlledAllowance - f.controlledGrams) + 'g';
const statusBox = () => {
  const output = node('p', '', 'output');
  output.setAttribute('role', 'status');
  return output;
};
const tag = h => h === 'controlled' ? '受限' : '普通';

// Shared submit wiring for both group forms.
function wire(form, submit, output, busy, run) {
  form.addEventListener('submit', async event => {
    event.preventDefault();
    submit.disabled = true;
    output.classList.remove('danger');
    output.textContent = busy;
    try {
      await run(output);
    } catch (error) {
      output.textContent = error.message;
      output.classList.add('danger');
    } finally {
      submit.disabled = false;
    }
  });
}

function booking(flights, context, refresh) {
  const form = node('form', undefined, 'action');
  form.append(node('h3', '锁入团组订舱'));
  const inputs = [
    field({ name: 'group', label: '团组单号' }),
    field({ name: 'flight', label: '目标航班',
      options: flights.map(f => [f.id, f.id + ' · ' + f.gate]), initial: flights[0].id }),
    field({ name: 'deadline', label: '截止时点 UTC' }),
    field({ name: 'members', label: '成员（逗号分隔）' })
  ];
  const submit = node('button', '锁定订舱');
  const output = statusBox();
  form.append(...inputs, submit, output);
  wire(form, submit, output, '锁定', async () => {
    const data = Object.fromEntries(new FormData(form));
    const list = data.members.split(/[\s,，]+/).filter(Boolean);
    const result = await context.post({
      parcel: list[0], version: await context.version(list[0]), role: 'ramp', action: 'bookGroup',
      data: { group: data.group, flight: data.flight, deadline: data.deadline, members: list }
    });
    output.textContent = result.group.id + ' 锁 ' + result.group.members.length + ' 成员';
    form.reset();
    refresh();
  });
  return form;
}

async function handoff(group, context, refresh) {
  const form = node('form', undefined, 'action');
  form.append(node('h3', '子集交接'));
  const waiting = group.members.filter(m => m.stage === 'allocated');
  await Promise.all(waiting.map(m => context.version(m.parcel)));
  const picked = [];
  for (const member of waiting) {
    const row = node('label', undefined, 'mr');
    const checkbox = node('input');
    checkbox.type = 'checkbox';
    checkbox.name = 'pick-' + member.parcel;
    const id = member.parcel;
    const seal = field({ name: 'seal-' + id, label: id + ' 封签' });
    const receipt = field({ name: 'receipt-' + id, label: id + ' 回执' });
    const sealInput = seal.querySelector('input');
    const receiptInput = receipt.querySelector('input');
    sealInput.required = receiptInput.required = false;
    sealInput.disabled = receiptInput.disabled = true;
    sealInput.value = context.seal(id);
    checkbox.addEventListener('change', () => {
      sealInput.disabled = receiptInput.disabled = !checkbox.checked;
    });
    row.append(checkbox, node('span', id + ' · ' + member.grams + 'g · ' + tag(member.handling)));
    form.append(row, seal, receipt);
    picked.push({ member, checkbox, sealInput, receiptInput });
  }
  const submit = node('button', '确认交接');
  const output = statusBox();
  form.append(submit, output);
  wire(form, submit, output, '交接中', async () => {
    const handoffs = picked.filter(i => i.checkbox.checked).map(i => ({
      parcel: i.member.parcel, seal: i.sealInput.value, receipt: i.receiptInput.value
    }));
    if (!handoffs.length) throw new Error('请勾选过检且封签无误的成员');
    const anchor = handoffs[0].parcel;
    const result = await context.post({
      parcel: anchor, version: await context.version(anchor), role: 'ramp', action: 'groupDispatch',
      data: { group: group.id, handoffs }
    });
    output.textContent = '冻结 ' + result.parcels.length + ' 回执';
    refresh();
  });
  return form;
}

async function card(group, context, refresh) {
  const box = node('div', undefined, 'gc');
  const total = group.members.reduce((sum, m) => sum + m.grams, 0);
  box.append(node('h3', group.id + ' · ' + stages[group.stage]), facts([
    group.flight + ' · 截止 ' + group.deadline,
    '承诺 ' + total + 'g · ' + group.members.length + ' 箱',
    ...group.members.map(m => m.parcel + ' · ' + m.grams + 'g · '
      + tag(m.handling) + ' · ' + mStage(m.stage) + (m.receipt ? ' · ' + m.receipt : ''))
  ]));
  if (group.settledAt) box.append(node('p', '未兑现 ' + group.settledAt + ' 退池。', 'note'));
  if (group.stage === 'active') {
    box.append(node('p', '仅过检、封签无误可勾选。', 'note'), await handoff(group, context, refresh));
  }
  return box;
}

export async function render({ request, post, close }) {
  const root = node('div');
  const heading = node('div', undefined, 'section-head');
  heading.append(node('h2', '团组订舱'), button('关闭', close));
  const notice = node('p', '', 'note');
  notice.setAttribute('role', 'status');
  const poolFacts = node('ul', undefined, 'fact-list');
  const bookingSlot = node('div');
  const list = node('div');
  const versions = new Map();
  const seals = new Map();
  const context = {
    request, post, seal: id => seals.get(id) ?? '',
    async version(id) {
      let version = versions.get(id);
      if (version === undefined) {
        const parcel = await request('/api/parcels/' + encodeURIComponent(id));
        version = parcel.version;
        versions.set(id, version);
        seals.set(id, parcel.seal);
      }
      return version;
    }
  };
  async function show() {
    notice.classList.remove('danger');
    notice.textContent = '读取中';
    try {
      const [flights, groups] = await Promise.all([request('/api/flights'), request('/api/groups')]);
      versions.clear();
      seals.clear();
      poolFacts.replaceChildren(...flights.map(f => node('li', poolLine(f))));
      bookingSlot.replaceChildren(booking(flights, context, show));
      list.replaceChildren(...await Promise.all(groups.map(g => card(g, context, show))));
      notice.textContent = groups.length ? groups.length + ' 团组' : '尚无订舱';
    } catch (error) {
      notice.textContent = error.message;
      notice.classList.add('danger');
    }
  }

  root.append(heading, node('h3', '航班可用池'), poolFacts, bookingSlot, notice, list);
  await show();
  return root;
}