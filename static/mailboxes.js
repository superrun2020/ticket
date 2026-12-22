'use strict';

const $ = selector => document.querySelector(selector);
const params = new URLSearchParams(location.search);
const dialog = $('dialog');
let data, binding, saving = false, editorVersion = 0;
const errors = {
  ADMIN_REQUIRED: '需要管理员权限。',
  WORKSPACE_CHANGED: '工作区已变化，请返回收件箱重新进入。',
  WORKSPACE_FORBIDDEN: '仅支持在 GeekForest 工作区绑定飞书邮箱。',
  MAILBOX_EXISTS: '邮箱已存在，请检查地址或联系管理员。',
  DOMAIN_NOT_FOUND: '该域名不可用，请重新选择。',
  INVALID_MAILBOX_USERNAME: '请使用字母或数字开头和结尾，中间可包含 . _ + -。',
  MAILBOX_MX_NOT_READY: '该域名的首选 MX 未指向 mail2.willech.com，或 DNS 暂不可用。未创建邮箱，请核对后重试或更换域名。',
  INVALID_MAILBOX_PASSWORD: '请使用至少 8 位英文、数字或半角符号作为邮箱密码。',
  MAILBOX_CONFIG_PENDING: '工单暂未加载该邮箱配置，请稍后重新检查。',
  INVALID_MAILBOX_INPUT: '请核对邮箱地址、名称及密码长度。',
  MAILBOX_SECRET_UNAVAILABLE: '服务端尚未配置凭据加密，请联系管理员。',
  FEISHU_MAIL_VERIFY_FAILED: '验证未通过。请确认已在飞书邮箱开启第三方客户端，检查邮箱地址、专用密码和网络连接。',
  MAIL_SERVICE_NOT_CONFIGURED: '邮件服务尚未配置，请联系管理员。',
  ORIGIN_REJECTED: '请求来源无效，请从工单系统重新进入。',
};

async function api(url, payload) {
  const options = {cache: 'no-store', signal: AbortSignal.timeout(60000)};
  if (payload) Object.assign(options, {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload),
  });
  const response = await fetch(url, options);
  if (response.status === 401) location.replace('/login');
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(result.detail?.error || result.error || 'FAILED');
  return result;
}

function inbox(address, workspace = data.workspace_id) {
  const query = new URLSearchParams({workspace});
  if (address) query.set('mailbox', address);
  return '/?' + query;
}

function element(tag, text, className = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function copyButton(label, getValue) {
  const button = element('button', label);
  button.onclick = async () => {
    button.disabled = true;
    try {
      await navigator.clipboard.writeText(await getValue());
      button.textContent = '已复制';
    } catch {
      button.textContent = '复制失败';
    } finally {
      setTimeout(() => { button.disabled = false; button.textContent = label; }, 1400);
    }
  };
  return button;
}

const checks = new Map();
const checkNames = {imap: 'IMAP 收信登录', smtp: 'SMTP 发信登录', worker: '工单同步',
  bound: '域名绑定', mx: 'MX', spf: 'SPF', dkim: 'DKIM', dmarc: 'DMARC', catalog: '域名信息'};

async function verify(id) {
  if (checks.get(id)?.pending) return;
  checks.set(id, {pending: true, text: '正在检查收发登录、工单同步和域名配置…'});
  render();
  try {
    const {ready, checks: result} = await api('/api/admin/mailboxes/' + encodeURIComponent(id) + '/verify', {});
    const failed = Object.keys(result).filter(k => !result[k]).map(k => checkNames[k] || k);
    checks.set(id, {ready, text: ready ? 'IMAP、SMTP 登录、工单同步和域名检查均通过。'
      : '待处理项目：' + failed.join('、') + '。请检查账户和域名设置后重试。'});
  } catch (error) {
    checks.set(id, {text: errors[error.message] || '暂时无法验证收发，请稍后重新检查，无需重复创建。'});
  }
  render();
}

function row(mailbox) {
  const {email, name, mailbox_tag, enabled, config, provider, id} = mailbox;
  const item = element('article', '', 'row');
  const identity = element('div', '', 'identity');
  const link = element(enabled ? 'a' : 'strong', email);
  if (enabled) link.href = inbox(email, mailbox.workspace_id);
  const actions = element('div', '', 'actions');
  actions.append(copyButton('复制邮箱', () => email));
  identity.append(link, element('span', mailbox.workspace_name, 'workspace-label'));
  item.append(identity, element('span', enabled ? '已启用' : '已停用', enabled ? 'badge' : 'badge off'), actions);
  if (mailbox.workspace_id !== data.workspace_id) {
    identity.append(element('p', [name, mailbox_tag].filter(Boolean).join(' · ')));
    if (enabled) {
      const open = element('a', '切换并打开', 'open-workspace');
      open.href = link.href;
      actions.append(open);
    }
    return item;
  }
  const service = {feishu: '飞书邮箱', google: 'Google', stalwart: 'Mail2', standard: '标准邮箱'}[provider] || provider;
  const imap = config.imap_host + ':' + config.imap_port;
  const smtp = config.smtp_host + ':' + config.smtp_port;
  identity.append(element('p', [name, mailbox_tag, service].filter(Boolean).join(' · ')),
    element('small', 'IMAP ' + imap + '　 SMTP ' + smtp));
  actions.append(copyButton('复制 SMTP/IMAP', () => [
      'Email: ' + email, 'IMAP: ' + imap + ' SSL', 'IMAP username: ' + config.imap_username,
      'SMTP: ' + smtp + (config.smtp_ssl ? ' SSL' : ' STARTTLS'), 'SMTP username: ' + config.smtp_username,
    ].join('\n')));
  if (mailbox.password_available && provider !== 'feishu') {
    actions.append(copyButton('复制密码', async () => {
      const result = await api('/api/admin/mailboxes/' + encodeURIComponent(id) + '/secret', {});
      return result.password;
    }));
  }
  if (enabled && id.startsWith('managed-stalwart-inbox-')) {
    const check = checks.get(id);
    const button = element('button', check?.pending ? '检查中…' : '检查收发');
    button.disabled = !!check?.pending;
    button.onclick = () => verify(id);
    actions.append(button);
    if (check) identity.append(element('p', check.text, check.pending ? '' : check.ready ? 'pass' : 'warn'));
  }
  return item;
}

function searchText(value) {
  return String(value || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
}

function render() {
  if (!data) return;
  const query = searchText($('#search').value);
  const scope = $('#scope').value;
  const status = $('#filter').value;
  const items = data.mailboxes.filter(m => (!scope || m.workspace_id === scope)
    && (!status || String(Number(m.enabled)) === status)
    && (!query || [m.name, m.email, m.mailbox_tag, m.workspace_name, m.workspace_id]
      .some(value => searchText(value).includes(query))));
  $('#count').textContent = items.length + ' 个邮箱';
  $('#list').replaceChildren(...(items.length ? items.map(row) :
    [element('p', data.mailboxes.length ? '没有匹配的邮箱' : '暂无邮箱', 'empty')]));
}

async function load(message = '') {
  $('#refresh').disabled = $('#create').disabled = $('#bind').disabled = true;
  $('#status').textContent = message || '正在加载邮箱…';
  try {
    const next = await api('/api/admin/mailboxes?all_workspaces=true');
    if ((params.has('workspace') && params.get('workspace') !== next.workspace_id)
        || (data && data.workspace_id !== next.workspace_id)) throw new Error('WORKSPACE_CHANGED');
    data = next;
    $('#workspace').textContent = '当前工作区 · ' + data.workspace_name;
    const scope = $('#scope');
    const previous = scope.value;
    const workspaces = new Map(data.mailboxes.map(m => [m.workspace_id, m.workspace_name]));
    scope.replaceChildren(new Option('全部工作区', ''),
      ...Array.from(workspaces, ([id, name]) => new Option(name, id)));
    scope.value = workspaces.has(previous) ? previous : '';
    $('#back').href = inbox(params.get('mailbox'));
    $('#bind').hidden = data.workspace_id !== 'geekforest';
    $('#create').disabled = $('#bind').disabled = false;
    $('#status').textContent = message;
    render();
  } catch (error) {
    data = null;
    $('#list').replaceChildren();
    $('#count').textContent = '';
    $('#status').textContent = message + (errors[error.message] || '邮箱列表加载失败，请刷新。');
  } finally {
    $('#refresh').disabled = false;
  }
}

function generatePassword() {
  // 64 characters, so each random byte maps evenly to the alphabet.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@';
  let password;
  do {
    const bytes = crypto.getRandomValues(new Uint8Array(20));
    password = Array.from(bytes, byte => alphabet[byte % alphabet.length]).join('');
  } while (!/[A-Z]/.test(password) || !/[a-z]/.test(password) || !/[0-9]/.test(password) || !/[!@]/.test(password));
  return password;
}

function resetPasswordNote() {
  $('#generatePassword').textContent = '默认密码';
  $('#passwordNote').textContent = '';
}

$('#generatePassword').onclick = () => {
  if (binding || saving) return;
  $('#password').value = generatePassword();
  $('#generatePassword').textContent = '重新生成';
  $('#passwordNote').textContent = '已填入 20 位随机密码。创建成功后，可在邮箱列表中复制密码。';
};
$('#password').oninput = resetPasswordNote;

async function openEditor(isFeishu) {
  const version = ++editorVersion;
  binding = isFeishu;
  $('#editor').reset();
  $('#formTitle').textContent = binding ? '绑定飞书邮箱' : '新建邮箱';
  $('#hint').textContent = data.workspace_name + ' · ' + (binding
    ? '在飞书邮箱设置中开启第三方客户端并生成专用密码。仅接收绑定后的新邮件，不导入历史邮件。'
    : '创建前检查域名收信路由，创建后自动验证收发登录。新邮件将进入当前工作区。');
  $('#hosted').hidden = $('#username').disabled = $('#domain').disabled = binding;
  $('#external').hidden = $('#email').disabled = !binding;
  $('#tag').replaceChildren(...data.tags.map(tag => new Option(tag, tag, false, tag === '未分类')));
  $('#passwordLabel').textContent = binding ? '飞书邮箱客户端专用密码' : '邮箱密码（至少 8 位）';
  $('#generatePassword').hidden = binding;
  resetPasswordNote();
  $('#password').minLength = binding ? 1 : 8;
  $('#password').maxLength = binding ? 256 : 500;
  $('#domain').replaceChildren();
  $('#save').textContent = binding ? '验证并绑定' : '创建并接入工单';
  $('#save').disabled = !binding;
  $('#formStatus').textContent = binding ? '' : '正在加载可用域名…';
  dialog.showModal();
  $(binding ? '#email' : '#username').focus();
  if (binding) return;
  try {
    const {domains} = await api('/api/admin/mailbox-domains');
    if (version !== editorVersion) return;
    $('#domain').replaceChildren(new Option('请选择域名', ''), ...domains.map(d => new Option('@' + d, d)));
    $('#formStatus').textContent = domains.length ? '' : '没有可用域名，请先在「邮件、域名与邮箱设置」中添加域名。';
    $('#save').disabled = !domains.length;
  } catch (error) {
    if (version === editorVersion) $('#formStatus').textContent = errors[error.message] || '域名加载失败，请重新打开。';
  }
}

$('#editor').onsubmit = async event => {
  event.preventDefault();
  if (saving || $('#save').disabled) return;
  const common = {workspace_id: data.workspace_id, display_name: $('#display').value.trim(), mailbox_tag: $('#tag').value};
  const payload = binding
    ? {...common, mailbox_email: $('#email').value.trim(), app_password: $('#password').value}
    : {...common, username: $('#username').value.trim(), domain: $('#domain').value,
       password: $('#password').value, receive_new_mail: true};
  saving = $('#generatePassword').disabled = $('#save').disabled = $('#cancel').disabled = $('#close').disabled = true;
  $('#formStatus').textContent = binding ? '正在验证 IMAP 和 SMTP…' : '正在创建邮箱…';
  try {
    const result = await api(binding ? '/api/admin/feishu-mailboxes' : '/api/admin/mail-service/mailboxes', payload);
    dialog.close();
    $('#search').value = result.mailbox.email;
    $('#scope').value = $('#filter').value = '';
    const hostedId = !binding && result.mailbox.mailbox_id;
    await load(result.mailbox.email + (binding ? ' 已绑定，IMAP 和 SMTP 登录验证通过。' : ' 已创建。'));
    if (hostedId && data) void verify(hostedId);
  } catch (error) {
    const address = binding ? payload.mailbox_email : payload.username + '@' + payload.domain;
    const existing = error.message === 'MAILBOX_EXISTS' &&
      data.mailboxes.find(m => m.email.toLowerCase() === address.toLowerCase());
    $('#formStatus').textContent = existing
      ? '邮箱已存在于「' + existing.workspace_name + '」，可在全部工作区中搜索该地址。'
      : errors[error.message] || '未能确认操作结果，请刷新列表核对后再试。';
  } finally {
    $('#password').value = '';
    resetPasswordNote();
    saving = $('#generatePassword').disabled = $('#save').disabled = $('#cancel').disabled = $('#close').disabled = false;
  }
};
dialog.oncancel = event => { if (saving) event.preventDefault(); };
dialog.onclose = () => { editorVersion++; $('#editor').reset(); };
$('#close').onclick = $('#cancel').onclick = () => dialog.close();
$('#search').oninput = $('#scope').onchange = $('#filter').onchange = render;
$('#bind').onclick = () => openEditor(true);
$('#create').onclick = () => openEditor(false);
$('#refresh').onclick = () => load();
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
load();
