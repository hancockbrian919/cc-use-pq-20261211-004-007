import { button, node, request, waitingNames } from './components.js';

const list = document.querySelector('#queue-list');
const filter = document.querySelector('#filter');
const next = document.querySelector('#next');
const status = document.querySelector('#queue-status');
const workspace = document.querySelector('#workspace');
let pageGeneration = 0;
let viewGeneration = 0;
let activeParcel;
let page;
let returnFocus;
let sessionCommand;

const panels = {
  warehouse: ['仓内核对', () => import('./panels/warehouse.js')],
  customs: ['清单查验', () => import('./panels/customs.js')],
  security: ['航空安检', () => import('./panels/security.js')],
  ramp: ['装载交接', () => import('./panels/ramp.js')],
  history: ['处理记录', () => import('./panels/history.js')]
};

async function postCommand(body) {
  const fingerprint = JSON.stringify(body);
  const id = sessionCommand?.fingerprint === fingerprint ? sessionCommand.id : requestCode();
  sessionCommand = { id, fingerprint };
  const result = await request('/api/commands', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ request: id, ...body })
  });
  if (sessionCommand?.id === id) sessionCommand = undefined;
  return result;
}

async function queue(continued = false, recovered = false) {
  const turn = ++pageGeneration;
  const query = new URLSearchParams({ waiting: filter.value });
  if (continued && page?.next) {
    query.set('after', page.next);
    query.set('epoch', page.epoch);
  }
  next.disabled = true;
  try {
    const data = await request('/api/queue?' + query);
    if (pageGeneration !== turn) return;
    page = data;
    status.textContent = data.records.length
      ? '本页 ' + data.records.length + ' 箱 · 全站 ' + data.counts.reduce((sum, item) => sum + item.quantity, 0) + ' 箱'
      : '当前范围没有货箱';
    if (recovered) status.textContent = '队列已更新，已返回第一页。' + status.textContent;
    const rows = data.records.map(parcel => {
      const row = node('li', undefined, 'ticket');
      const select = button(parcel.id, () => {
        returnFocus = select;
        selectParcel(parcel.id, true);
      });
      select.setAttribute('aria-label', parcel.id);
      select.append(node('small', waitingNames[parcel.waiting] + ' · ' + parcel.lines + ' 份清单'));
      row.append(select);
      return row;
    });
    list.replaceChildren(...rows);
    next.hidden = !data.next;
  } catch (error) {
    if (pageGeneration !== turn) return;
    if (error.code === 'PAGE_CHANGED' && continued) return queue(false, true);
    status.textContent = error.message;
  } finally {
    if (pageGeneration === turn) next.disabled = false;
  }
}

function show(message, danger = false) {
  workspace.hidden = false;
  workspace.replaceChildren(node('p', message, danger ? 'danger' : 'note'));
}

async function selectParcel(id, focus = false) {
  const turn = ++viewGeneration;
  activeParcel = undefined;
  show('正在读取 ' + id);
  try {
    const parcel = await request('/api/parcels/' + encodeURIComponent(id));
    if (turn !== viewGeneration) return;
    activeParcel = parcel;
    render(parcel);
    if (focus) workspace.querySelector('h2').focus({ preventScroll: true });
  } catch (error) {
    if (turn === viewGeneration) show(error.message, true);
  }
}

function render(parcel) {
  const heading = node('div', undefined, 'section-head');
  const title = node('h2', parcel.id);
  title.tabIndex = -1;
  heading.append(title, button('关闭', close));
  const tabs = node('div', undefined, 'tablist');
  const detail = node('div', undefined, 'detail');
  const meta = node('p',
    waitingNames[parcel.stage === 'open' ? parcel.readiness.waiting : parcel.stage] + ' · 申报第 ' + parcel.revision + ' 版',
    'meta');
  const enabled = parcel.stage === 'dispatched' ? ['ramp', 'history'] : Object.keys(panels);
  for (const key of enabled) {
    const tab = button(panels[key][0], () => openPanel(key, parcel, detail, tabs, tab));
    tab.setAttribute('aria-pressed', 'false');
    tabs.append(tab);
  }
  workspace.replaceChildren(heading, meta, tabs, detail);
  workspace.hidden = false;
}

async function openPanel(key, parcel, detail, tabs, selected) {
  const turn = ++viewGeneration;
  for (const control of tabs.children) control.setAttribute('aria-pressed', String(control === selected));
  detail.replaceChildren(node('p', '正在读取工位', 'note'));
  try {
    const panel = await panels[key][1]();
    if (turn !== viewGeneration) return;
    const allowed = () => turn === viewGeneration;
    const content = await panel.render(parcel, {
      request,
      submit: (action, data) => submit(key, action, data, parcel, allowed)
    });
    if (allowed()) detail.replaceChildren(content);
  } catch (error) {
    if (turn === viewGeneration) detail.replaceChildren(node('p', error.message, 'danger'));
  }
}

function close() {
  viewGeneration++;
  activeParcel = undefined;
  workspace.hidden = true;
  const target = returnFocus?.isConnected ? returnFocus : document.querySelector('#scan-input');
  target.focus({ preventScroll: true });
  returnFocus = undefined;
}

function requestCode() {
  return 'UI-' + crypto.randomUUID().replaceAll('-', '').slice(0, 25).toUpperCase();
}

async function submit(role, action, data, parcel, allowed) {
  try {
    await postCommand({ parcel: parcel.id, version: parcel.version, role, action, data });
  } catch (error) {
    if (error.code === 'STALE_VERSION' && allowed()) {
      await selectParcel(parcel.id);
      if (activeParcel?.id === parcel.id) {
        workspace.prepend(node('p', '货箱已刷新，请看新版后重新办理。', 'danger'));
      }
    }
    throw error;
  }
  if (allowed()) await selectParcel(parcel.id);
  await queue();
}

document.querySelector('#find').addEventListener('submit', event => {
  event.preventDefault();
  returnFocus = document.querySelector('#scan-input');
  selectParcel(returnFocus.value.trim().toUpperCase(), true);
});
document.querySelector('#new-parcel').addEventListener('click', async event => {
  returnFocus = event.currentTarget;
  activeParcel = undefined;
  const turn = ++viewGeneration;
  show('正在读取入站登记');
  try {
    const panel = await panels.warehouse[1]();
    if (turn !== viewGeneration) return;
    workspace.replaceChildren(panel.registration((id, data) =>
      submit('warehouse', 'register', data, { id, version: 0 }, () => turn === viewGeneration)),
    button('关闭', close));
  } catch (error) {
    if (turn === viewGeneration) show(error.message, true);
  }
});
document.querySelector('#manifest').addEventListener('click', async event => {
  returnFocus = event.currentTarget;
  activeParcel = undefined;
  const turn = ++viewGeneration;
  show('正在读取航班交接单');
  try {
    const manifest = await import('./panels/manifest.js');
    if (turn !== viewGeneration) return;
    const panel = await manifest.render({ request, close });
    if (turn === viewGeneration) workspace.replaceChildren(panel);
  } catch (error) {
    if (turn === viewGeneration) show(error.message, true);
  }
});
document.querySelector('#groups').addEventListener('click', async event => {
  returnFocus = event.currentTarget;
  activeParcel = undefined;
  const turn = ++viewGeneration;
  show('正在读取团组订舱');
  try {
    const groups = await import('./panels/groups.js');
    if (turn !== viewGeneration) return;
    const panel = await groups.render({ request, post: postCommand, close });
    if (turn === viewGeneration) workspace.replaceChildren(panel);
  } catch (error) {
    if (turn === viewGeneration) show(error.message, true);
  }
});
filter.addEventListener('change', () => queue());
next.addEventListener('click', () => queue(true));

queue();
