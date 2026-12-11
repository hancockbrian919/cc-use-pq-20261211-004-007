export const waitingNames = {
  scan: '待实扫',
  discrepancy: '实扫有差异',
  customs: '待清单查验',
  security: '待安检',
  ramp: '可预留',
  allocated: '已预留',
  dispatched: '已交接'
};

export function node(tag, value, className) {
  const element = document.createElement(tag);
  if (value !== undefined) element.textContent = String(value);
  if (className) element.className = className;
  return element;
}

export function button(label, click) {
  const element = node('button', label);
  element.type = 'button';
  element.addEventListener('click', click);
  return element;
}

export function facts(values) {
  const list = node('ul', undefined, 'fact-list');
  for (const value of values) list.append(node('li', value));
  return list;
}

export async function request(path, options) {
  const response = await fetch(path, options);
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.message), result);
  return result;
}

export function field({ name, label, initial = '', type = 'text', options, help }) {
  const wrapper = node('label', label);
  let input;
  if (options) {
    input = node('select');
    for (const [value, title] of options) {
      const option = node('option', title);
      option.value = value;
      input.append(option);
    }
  } else if (type === 'textarea') {
    input = node('textarea');
    input.spellcheck = false;
  } else {
    input = node('input');
    input.type = type;
    if (type === 'number') input.min = '0';
  }
  input.name = name;
  input.value = initial;
  input.required = true;
  wrapper.append(input);
  if (help) wrapper.append(node('span', help, 'note'));
  return wrapper;
}

export function actionForm(title, fields, submit) {
  const form = node('form', undefined, 'action');
  form.append(node('h3', title), ...fields.map(field));
  const submitButton = node('button', title);
  submitButton.type = 'submit';
  const output = node('p', '', 'output');
  output.setAttribute('role', 'status');
  form.append(submitButton, output);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    submitButton.disabled = true;
    output.textContent = '正在提交';
    output.classList.remove('danger');
    try {
      await submit(Object.fromEntries(new FormData(form)));
      output.textContent = '操作已确认';
    } catch (error) {
      output.textContent = error instanceof SyntaxError ? '请检查 JSON 格式' : error.message;
      output.classList.add('danger');
    } finally {
      submitButton.disabled = false;
    }
  });
  return form;
}

export const resultChoices = [['pass', '通过'], ['hold', '待复查']];
export const reason = label => ({ name: 'reason', label });
