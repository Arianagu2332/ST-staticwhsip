import { pause, resume, invalidate, reopenLine } from './events.js';
import {
  reconcileSources,
  initial,
  defaults,
  genres,
  styleTags,
  reset,
  sync,
  identity,
  replyCount,
  available,
  checkpoint,
  build,
  plan,
  route,
  endpoint,
  style,
  inject,
  permOf,
  defaultPerm,
  VERSION,
  exportSettings,
  importSettings,
} from './core.js';
import { clean, read, detectWorldbookNames, normalizeWorldbook } from './memory.js';
import {
  providers,
  providerById,
  maskKey,
  fetchModels,
  requestChat,
  normalizeSchemes,
  sanitizeScheme,
} from './api.js';

const ctx = () => window.SillyTavern.getContext(),
  id = 'silent-band',
  listeners = [];
let root,
  menuEntry,
  menuRetryTimer,
  menuObserver,
  timer,
  epoch = 0,
  account,
  shown,
  live = true;
let activeTab = 'director',
  wbNames = [],
  wbLoading = false,
  wbTried = false,
  wbOpen = '',
  wbScroll = 0,
  apiHint = '',
  apiHintKind = '';
const wbCache = new Map(),
  wbErrors = new Map(),
  modelLists = new Map(),
  secrets = new Map(),
  recentRaw = new Map();

const key = (...parts) => `${id}:${account}:${JSON.stringify(parts)}`;
const schemesKey = () => `${id}:${account}:schemes`;
const keysKey = () => `${id}:${account}:keys`;
const rememberKeyPref = () => `${id}:${account}:rememberKey`;
const get = (k, d) => JSON.parse(localStorage.getItem(k) ?? 'null') ?? d;
const put = (k, v) => localStorage.setItem(k, JSON.stringify(v));
const clear = () => ctx().setExtensionPrompt(id, '', 1, 1, false, 0);
const rememberKey = () => {
  try {
    return get(rememberKeyPref(), true) !== false;
  } catch {
    return true;
  }
};
function persistSecrets() {
  try {
    if (!rememberKey() || !secrets.size) {
      localStorage.removeItem(keysKey());
      return true;
    }
    localStorage.setItem(keysKey(), JSON.stringify(Object.fromEntries(secrets)));
    return true;
  } catch {
    return false;
  }
}
function storedKeyOf(base) {
  try {
    const all = JSON.parse(localStorage.getItem(keysKey()) ?? 'null');
    return all && typeof all === 'object' && typeof all[base] === 'string' ? all[base] : '';
  } catch {
    return '';
  }
}
const el = (tag, parent, text) => {
  const n = document.createElement(tag);
  if (text != null) n.textContent = text;
  parent.append(n);
  return n;
};

function closePanel() {
  if (!root || root.hidden) return;
  root.hidden = true;
  menuEntry?.querySelector('.list-group-item')?.focus?.();
}

function togglePanel() {
  if (!root) return;
  root.hidden = !root.hidden;
  if (!root.hidden) {
    mount(false);
    root.querySelector('.sb-close')?.focus?.();
  }
}

function migrate(raw) {
  const base = initial();
  if (!raw || typeof raw !== 'object') return base;
  const c = { ...base, ...raw };
  c.perm = { ...base.perm, ...(raw.perm && typeof raw.perm === 'object' ? raw.perm : {}) };
  if (!raw.perm) {
    c.perm.notes = raw.sendNotes !== false;
    c.perm.lines = raw.sendLines !== false;
    c.perm.blocks = raw.blocks === true;
  }
  c.worldbook =
    raw.worldbook && typeof raw.worldbook === 'object' && raw.worldbook.books ? raw.worldbook : { books: {} };
  if (!Array.isArray(c.tags)) c.tags = [];
  if (!Array.isArray(c.cut)) c.cut = [];
  if (!Array.isArray(c.ledger)) c.ledger = [];
  if (!Array.isArray(c.history)) c.history = [];
  return c;
}

function scope() {
  const x = ctx(),
    card =
      x.groupId != null && x.groupId !== '' ? `group:${x.groupId}` : x.characters?.[x.characterId]?.avatar;
  const chat = x.getCurrentChatId?.() || x.chatId;
  if (!card || !chat || !account) return null;
  const k = key('chat', card, chat),
    c = migrate(get(k, null));
  return { x, k, c, card, pk: key('card', card), gk: key('default') };
}

function normalizePrompt(v) {
  if (!v || typeof v !== 'object') return { ...defaults };
  return Object.fromEntries(
    Object.keys(defaults).map((k) => [k, typeof v[k] === 'string' ? v[k] : defaults[k]]),
  );
}
const prompts = (s) => normalizePrompt(get(s.pk, null) || get(s.gk, null));
const readSchemes = () => normalizeSchemes(get(schemesKey(), []));

function snapshot(s) {
  if (s.c.away) return { rows: [], ok: false, missing: [], profiles: [], world: [], double: false };
  const perm = permOf(s.c);
  const data = read(s.x, window.YuzukiMemory, {
    blocks: !!(s.c.enabled && perm.blocks),
    snapshots: !!(
      s.c.snapshots &&
      s.c.sendSetting !== false &&
      perm.notes &&
      !s.c.floor &&
      !s.c.pauses?.length
    ),
    perm,
    worldbooks: [...wbCache.values()],
  });
  return { ...data, rows: available(s.c, data) };
}

// Only the locally chosen genre may enter the request, not raw local context.
function recommend(s, data) {
  const { c } = s;
  if (c.genre || c.reference || c.away) return c;
  const local =
    (c.sendSetting !== false ? clean(c.setting || '') : '') +
    ' ' +
    (data.rows || []).map((r) => r.text).join(' ');
  const genre = style({ ...c, setting: '' }, local).split(' / ')[0];
  return { ...c, genre };
}

// An additive update does not revoke old evidence. Any disappearance invalidates the cue.
function stamp(row) {
  let a = 2166136261,
    b = 5381;
  for (const ch of JSON.stringify(row)) {
    a = Math.imul(a ^ ch.charCodeAt(0), 16777619);
    b = Math.imul(b, 33) ^ ch.charCodeAt(0);
  }
  return `${a}:${b}`;
}
function sourceRows(rows) {
  return rows.filter((r) => r.kind !== 'snapshot' && r.a != null && r.b != null);
}
function reconcile(s) {
  const { c, x } = s;
  sync(c, x.chat);
  const data = snapshot(s);
  if (!data.ok && !c.blocks && !c.manual) return data;
  const next = reconcileSources(c.book, sourceRows(data.rows), stamp);
  if (next !== c.book) {
    c.book = next;
    delete c.actual;
    delete c.last;
    c.message = next ? '总结已合并，等待新提示' : '依据已撤销，旧手记已停用';
    clear();
  }
  return data;
}
function version(s, rows) {
  return JSON.stringify([epoch, s.k, identity(s.x.chat), rows, prompts(s), route(s.x, s.c), s.c.rev]);
}
function safeError(e) {
  return /^(仅支持|不支持|请指定|请先配置|自定义地址|缺少授权|预算耗尽|超过输入|超时|请求超时|请求已取消|权限不足|模型拒绝|响应被截断|空响应|JSON 解析失败|字段缺失|独立连接|HTTP |网络或跨域|返回格式|请先填写|请先选择|设置文件|方案)/.test(
    String(e?.message || ''),
  )
    ? e.message
    : '无法安全处理，请检查存储、接口或输入';
}

async function requestJsonHost(url, options, seconds) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), seconds * 1000);
  try {
    let res;
    try {
      res = await fetch(url, { ...options, signal: controller.signal });
    } catch {
      const err = Error(controller.signal.aborted ? '超时' : '网络或跨域失败');
      err.code = controller.signal.aborted ? 'TIMEOUT' : 'NETWORK';
      throw err;
    }
    if (!res.ok) {
      const permission = res.status === 401 || res.status === 403;
      const err = Error(permission ? `权限不足（HTTP ${res.status}）` : `HTTP ${res.status}`);
      err.status = res.status;
      err.code = permission ? 'PERMISSION' : 'HTTP';
      throw err;
    }
    let data;
    try {
      data = await res.json();
    } catch {
      const err = Error(`返回格式不是有效 JSON（HTTP ${res.status}）`);
      err.status = res.status;
      err.code = 'FORMAT';
      throw err;
    }
    if (data && typeof data === 'object')
      Object.defineProperty(data, '__httpStatus', {
        value: res.status,
        enumerable: false,
        configurable: true,
      });
    return data;
  } finally {
    clearTimeout(timer);
  }
}
function sendHost(body, seconds) {
  return requestJsonHost(
    '/api/backends/chat-completions/generate',
    {
      method: 'POST',
      headers: ctx().getRequestHeaders(),
      body: JSON.stringify(body),
    },
    seconds,
  );
}

async function loadWorldbookData(x, name) {
  if (typeof x.loadWorldInfo === 'function') return await x.loadWorldInfo(name);
  if (typeof window.loadWorldInfo === 'function') return await window.loadWorldInfo(name);
  if (x.worldInfo && typeof x.worldInfo.get === 'function') return await x.worldInfo.get(name);
  const res = await fetch('/api/worldinfo/get', {
    method: 'POST',
    headers: x.getRequestHeaders(),
    body: JSON.stringify({ name }),
  });
  if (!res.ok) throw Error(`世界书 HTTP ${res.status}`);
  return await res.json();
}
async function ensureWorldbooks(force = false) {
  const x = ctx();
  const names = detectWorldbookNames(x);
  if (names.length) wbNames = names;
  const pending = wbNames.filter((n) => force || !wbCache.has(n));
  if (!pending.length) {
    wbLoading = false;
    return;
  }
  wbLoading = true;
  try {
    for (const name of pending) {
      try {
        wbCache.set(name, normalizeWorldbook(await loadWorldbookData(x, name), name));
        wbErrors.delete(name);
      } catch (e) {
        wbErrors.set(name, e?.message || '读取失败');
      }
    }
  } finally {
    wbLoading = false;
    if (shown && live) mount();
  }
}

function notice(k, msg) {
  const s = scope();
  if (s?.k === k) {
    s.c.message = msg;
    put(k, s.c);
    status();
  }
}

async function run(type = '自动') {
  const first = scope();
  if (!first?.c.enabled || first.c.away) return;
  if (type === '自动' && first.c.mode === '手动') return;
  const k = first.k;
  if (!navigator.locks) return notice(k, '缺少浏览器安全锁，已暂停请求');
  await navigator.locks
    .request(k, { ifAvailable: true }, async (lock) => {
      const s = scope();
      if (s?.k !== k || !s.c.enabled || s.c.away) return;
      if (!lock) {
        if (type !== '自动') notice(k, '已有规划在运行，本次未发送');
        return;
      }
      const { x, c } = s,
        data = reconcile(s),
        rows = data.rows;
      put(k, c);
      status();
      if (type === '自动' && !checkpoint(c, x.chat, rows)) return;
      const before = version(s, rows);
      const recommended = recommend(s, data);
      const target = route(x, c);
      const token = c.link === '独立' ? secrets.get(target.custom_url) : null;
      if (c.link === '独立' && !token) return notice(k, '请先填写独立 API 密钥，未发送');
      const current = () => {
        try {
          const now = scope();
          return (
            live &&
            now?.k === k &&
            now.c.enabled &&
            !now.c.away &&
            version(now, snapshot(now).rows) === before
          );
        } catch {
          return false;
        }
      };
      await plan({
        c,
        genre: recommended.genre,
        chat: x.chat,
        rows,
        type,
        preset: prompts(s),
        target,
        send: token
          ? (body, seconds) => requestChat(target.custom_url, token, body, seconds)
          : (body, seconds) => sendHost(body, seconds),
        current,
        save(entry, extra) {
          if (extra?.raw !== undefined) recentRaw.set(k, { raw: extra.raw, at: entry?.at ?? Date.now() });
          if (!entry) {
            c.message = '后台规划中';
            put(k, c);
            status();
            return;
          }
          const latest = get(k, null);
          if (!latest) return;
          const i = latest.ledger.findIndex((e) => e.at === entry.at);
          if (i < 0) return;
          const cleanEntry = { ...entry };
          delete cleanEntry.raw;
          delete cleanEntry.__raw;
          latest.ledger[i] = cleanEntry;
          if (cleanEntry.status === '已完成' && current())
            latest.book = {
              ...c.book,
              sources: sourceRows(rows).map((r) => ({ a: r.a, b: r.b, id: stamp(r) })),
            };
          if (latest.enabled && !latest.away) latest.message = cleanEntry.status;
          put(k, latest);
          status();
        },
      });
    })
    .catch((e) => notice(k, safeError(e)));
}

function schedule() {
  clearTimeout(timer);
  timer = setTimeout(() => run().catch(() => {}), 650);
}

function intercept(_chat, _size, _abort, type) {
  try {
    clear();
    const s = scope();
    if (!s?.c.enabled || s.c.away || !['normal', '', undefined].includes(type)) return;
    const { c, k, x } = s,
      data = reconcile(s),
      last = x.chat.at(-1);
    const skip =
      last?.is_user &&
      last.mes?.match(/跳过\s*([^，。！？\n]{1,32}?)(?=直接|然后|，|。|！|？|\n|$)/)?.[1]?.trim();
    if (clean(skip) && !c.cut.includes(skip)) {
      c.cut.push(skip);
      c.rev = crypto.randomUUID();
      if (c.book) c.book.events = [];
    }
    c.actual = inject(c, x.chat, data.rows);
    put(k, c);
    if (c.actual) x.setExtensionPrompt(id, c.actual, 1, 1, false, 0);
    status();
  } catch {
    try {
      clear();
    } catch {}
  }
}

function sourceSummary(c, data) {
  const perm = permOf(c);
  const counts = new Map();
  for (const r of data.rows) {
    const label = r.source || r.kind;
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  const lines = [...counts].map(([label, n]) => `· ${label}：${n} 条`);
  if (perm.notes && c.book?.note) lines.push('· 已有导演手记：1 份');
  const openLines = (c.book?.lines || []).filter((l) => !['已结', '作废'].includes(l.status));
  if (perm.lines && openLines.length) lines.push(`· 未解决故事线：${openLines.length} 条`);
  if (c.sendFacts !== false && clean(c.manual || '')) lines.push('· 手动补充：1 段');
  if (!lines.length) lines.push('· 无（请先在“资料授权”开启资料或填写手动补充）');
  return lines;
}

function startPlanning(s) {
  const now = scope();
  if (!now) return;
  const { c, x } = now;
  if (!c.enabled) return notice(now.k, '请先勾选“启用导演规划”');
  const data = snapshot(now);
  let dest;
  try {
    const t = route(x, c);
    dest = `${t.custom_url || t.chat_completion_source} · ${t.model}`;
  } catch (e) {
    return notice(now.k, safeError(e));
  }
  const lines = sourceSummary(c, data);
  const msg =
    `将发送以下已授权资料：\n${lines.join('\n')}\n` +
    `目的地：${dest}\n` +
    `将消耗 1 次请求（本聊天已占用 ${c.ledger.length}/${c.total} 次）。\n` +
    '确认开始规划？';
  if (!confirm(msg)) return;
  void run('手动');
}

function nextTrigger(c, x, data) {
  if (!c.enabled) return '未启用';
  if (c.away) return '导演离场中';
  if (c.mode === '手动') return '仅手动规划（联动与间隔不会自动调用）';
  const n = replyCount(x.chat);
  const last = [...c.ledger].reverse().find((e) => e.type === '自动');
  if (c.mode === '间隔') {
    const next = Math.max(1, Math.ceil((n + 1) / c.interval) * c.interval);
    const gapTxt = last ? `；距上次自动调用 ${n - last.n} 个有效回复（最少间隔 ${c.gap}）` : '';
    return `每 ${c.interval} 个有效回复；下个节点约为第 ${next} 个有效回复${gapTxt}`;
  }
  const covered = Math.max(
    0,
    ...data.rows.filter((r) => r.kind !== 'floor' && r.kind !== 'snapshot' && r.b != null).map((r) => r.b),
  );
  return `Yuzuki 新小结 / 大结完成后触发；当前摘要覆盖到消息 ${covered}，已处理到回复 ${last?.n ?? 0}`;
}

function status() {
  const s = scope(),
    node = root?.querySelector('[data-status]');
  if (!node || !s || s.k !== shown) return;
  const { c, x } = s,
    data = snapshot(s);
  let destination;
  try {
    const t = route(x, c);
    destination = `${t.custom_url || t.chat_completion_source} · ${t.model}`;
  } catch (e) {
    destination = safeError(e);
  }
  node.textContent = [
    `${!c.enabled ? '关闭' : c.away ? '离场' : c.mode} ｜ ${x.chat.length} 条消息 · ${replyCount(x.chat)} 个有效回复 · ${data.rows.length} 条可用资料`,
    data.missing?.length ? `资料表缺失：${data.missing.join('、')}，已降级` : '',
    data.double ? '⚠ Yuzuki 内置导演已开，请自行确认双导演。' : '',
    !c.away && !data.ok ? '未匹配 Yuzuki 快照。仅用主动导入或授权区块。' : '',
    !c.away && !data.rows.length ? '没有可用授权资料，自动暂停。' : '',
    `目的地：${destination}。独立计费，不继承正文预设。`,
    `已占用 ${c.ledger.length}/${c.total} 次 · 上次正文新增 ${c.actual?.length || 0} 字`,
    c.message,
  ]
    .filter(Boolean)
    .join('\n');
}

function mount(preserveScroll = true) {
  const oldList = root.querySelector?.('.sb-wb-list');
  if (oldList) wbScroll = oldList.scrollTop;
  const prevScroll = preserveScroll ? root.scrollTop : 0;
  const active = document.activeElement;
  const activeName = active?.name || active?.dataset?.tab || '';
  if (active && root.contains(active)) active.blur();
  root.replaceChildren();
  const shell = el('div', root);
  shell.className = 'sb-shell';
  shell.setAttribute('role', 'dialog');
  shell.setAttribute('aria-modal', 'true');
  shell.setAttribute('aria-labelledby', 'silent-band-title');
  const s = scope();
  shown = s?.k;

  const head = el('div', shell);
  head.className = 'sb-head';
  const title = el('div', head);
  title.className = 'sb-title';
  const titleText = el('strong', title, '无声频段 · 长篇导演');
  titleText.id = 'silent-band-title';
  el('span', title, ` v${VERSION}`).className = 'sb-ver';
  const closeBtn = el('button', head, '关闭');
  closeBtn.type = 'button';
  closeBtn.className = 'sb-close';
  closeBtn.setAttribute('aria-label', '关闭面板');
  closeBtn.onclick = closePanel;

  if (!s) {
    el('p', shell, '请先打开聊天。');
    return;
  }
  const { k, c, x } = s;

  const change = (fn, redraw = true) => {
    const now = scope();
    if (now?.k !== k) return mount(false);
    const a = now.c;
    fn(a, now);
    a.rev = crypto.randomUUID();
    put(k, a);
    clear();
    if (redraw) mount();
    else status();
  };

  const button = (p, text, fn, opts = {}) => {
    const b = el('button', p, text);
    b.type = 'button';
    if (opts.name) b.name = opts.name;
    if (opts.primary) b.className = 'sb-primary';
    b.onclick = () => {
      if (scope()?.k !== k) return mount(false);
      try {
        const r = fn(b);
        if (r && typeof r.catch === 'function')
          r.catch((e) => (opts.onError ? opts.onError(e) : notice(k, safeError(e))));
      } catch (e) {
        if (opts.onError) opts.onError(e);
        else notice(k, safeError(e));
      }
    };
    return b;
  };

  const checkbox = (p, name, label, checked, onChange, opts = {}) => {
    const l = el('label', p);
    l.className = 'sb-check' + (opts.cls ? ' ' + opts.cls : '');
    const n = el('input', l);
    n.type = 'checkbox';
    n.name = name;
    n.checked = !!checked;
    if (opts.aria) n.setAttribute('aria-label', opts.aria);
    el('span', l, label);
    n.addEventListener('change', () => {
      if (scope()?.k !== k) return mount(false);
      try {
        onChange(n.checked, n);
      } catch (e) {
        notice(k, safeError(e));
      }
    });
    return n;
  };

  function resetAfterChange(a, name) {
    if (['mode', 'interval'].includes(name)) a.base = ctx().chat.length;
    if (['manual', 'exclude', 'setting'].includes(name)) {
      delete a.book;
      delete a.last;
      delete a.actual;
    }
    if (['genre', 'reference', 'romance', 'pace', 'frequency', 'offscreen', 'limit'].includes(name)) {
      if (a.book) a.book.events = [];
    }
  }

  function field(p, name, label, opts = {}) {
    const wrap = el('label', p);
    wrap.className = 'sb-field' + (opts.cls ? ' ' + opts.cls : '');
    el('span', wrap, label).className = 'sb-label';
    let n;
    if (opts.type === 'select') {
      n = el('select', wrap);
      for (const o of opts.options || []) {
        const val = typeof o === 'string' ? o : o.value;
        const txt = typeof o === 'string' ? o || '留空推荐' : o.label;
        n.add(new Option(txt, String(val)));
      }
      const cur = c[name] ?? '';
      if (![...n.options].some((o) => o.value === String(cur))) n.add(new Option(String(cur), String(cur)));
      n.value = String(cur);
    } else if (opts.type === 'textarea') {
      n = el('textarea', wrap);
      n.rows = opts.rows || 3;
      n.value = c[name] ?? '';
      if (opts.placeholder) n.placeholder = opts.placeholder;
    } else {
      n = el('input', wrap);
      const numeric = opts.type === 'number';
      n.type = numeric ? 'text' : opts.type || 'text';
      if (numeric) {
        n.inputMode = opts.step && Number(opts.step) < 1 ? 'decimal' : 'numeric';
        n.pattern = opts.step && Number(opts.step) < 1 ? '[0-9]+([.][0-9]+)?' : '[0-9]+';
        n.autocomplete = 'off';
      }
      n.value = c[name] ?? '';
      if (opts.placeholder) n.placeholder = opts.placeholder;
      if (opts.min != null) n.min = opts.min;
      if (opts.max != null) n.max = opts.max;
      if (opts.step != null) n.step = opts.step;
      if (opts.autocomplete) n.autocomplete = opts.autocomplete;
    }
    n.name = name;
    if (opts.aria) n.setAttribute('aria-label', opts.aria);
    if (opts.onChange) {
      n.addEventListener('change', () => {
        if (scope()?.k !== k) return mount(false);
        try {
          opts.onChange(n.value, n);
        } catch (e) {
          notice(k, safeError(e));
        }
      });
    } else {
      n.addEventListener('change', () => {
        if (scope()?.k !== k) return mount(false);
        const cur = scope().c;
        const prev = cur[name];
        let val;
        if (typeof prev === 'number') {
          if (n.value === '' || !n.checkValidity()) {
            n.value = prev;
            return notice(k, '输入无效或超出范围');
          }
          val = Number(n.value);
        } else if (opts.type === 'textarea') {
          if (n.value.trim() && !clean(n.value)) {
            n.value = prev ?? '';
            return notice(k, '输入无效或包含不安全内容');
          }
          val = n.value;
        } else {
          if (n.value && !clean(n.value)) {
            n.value = prev ?? '';
            return notice(k, '输入无效或包含不安全内容');
          }
          if (name === 'url' && /[?#@]/.test(n.value)) {
            n.value = prev ?? '';
            return notice(k, '输入无效或包含不安全内容');
          }
          val = n.value;
        }
        change((a) => {
          a[name] = val;
          resetAfterChange(a, name);
          a.message = '已保存';
        }, opts.redraw !== false);
      });
    }
    return n;
  }

  // Header enable checkbox
  const enableRow = el('div', shell);
  enableRow.className = 'sb-enable';
  checkbox(enableRow, 'enabled', '启用导演规划', !!c.enabled, (checked) => {
    change((a) => {
      a.enabled = checked;
      a.away = false;
      a.base = ctx().chat.length;
      a.history = identity(ctx().chat);
      if (!a.enabled) reset(a, ctx().chat, '导演已关闭');
      else {
        if (a.closed) a.floor = a.base;
        a.message = '从当前继续，不追跑';
      }
      a.closed = true;
    });
  });
  const statusLine = el('p', shell);
  statusLine.dataset.status = '';

  // Tabs
  const tabs = [
    ['director', '定制导演'],
    ['permission', '资料授权'],
    ['console', '控制台'],
    ['api', 'API'],
    ['settings', '插件设置'],
  ];
  const nav = el('div', shell);
  nav.className = 'sb-tabs';
  nav.setAttribute('role', 'tablist');
  for (const [idTab, label] of tabs) {
    const b = el('button', nav, label);
    b.type = 'button';
    b.dataset.tab = idTab;
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', activeTab === idTab ? 'true' : 'false');
    b.className = 'sb-tab' + (activeTab === idTab ? ' is-active' : '');
    b.onclick = () => {
      activeTab = idTab;
      mount(false);
    };
  }
  const panel = el('div', shell);
  panel.className = 'sb-panel';
  panel.dataset.panel = activeTab;
  panel.setAttribute('role', 'tabpanel');

  // ---------------- 定制导演 ----------------
  function panelDirector(p) {
    el('h3', p, '作品方向');
    const grid = el('div', p);
    grid.className = 'sb-grid';
    field(grid, 'genre', '风格预设', {
      type: 'select',
      options: [
        { value: '', label: '自定义 / 随境推荐' },
        ...Object.keys(genres).map((g) => ({ value: g, label: g })),
      ],
    });
    field(grid, 'pace', '叙事节奏', { type: 'select', options: ['慢热', '自然', '紧凑'] });
    field(grid, 'frequency', '导演主动性', { type: 'select', options: ['克制', '适中', '主动'] });
    field(grid, 'romance', '感情比重', { type: 'select', options: ['无预设', '低', '中', '高', '感情为主'] });
    el('h4', p, '风格标签（可多选）');
    const tagBox = el('div', p);
    tagBox.className = 'sb-tags';
    for (const tag of styleTags) {
      const n = checkbox(tagBox, `tag_${tag}`, tag, (c.tags || []).includes(tag), (checked) => {
        change((a) => {
          const set = new Set(a.tags || []);
          if (checked) set.add(tag);
          else set.delete(tag);
          a.tags = [...set];
          if (a.book) a.book.events = [];
          a.message = '已保存';
        });
      });
      n.dataset.tag = tag;
    }
    field(p, 'reference', '详细自定义', {
      type: 'textarea',
      rows: 3,
      placeholder: '写下你想看的题材、剧情走向、镜头感、节奏、感情比重和禁区…',
    });
    checkbox(
      p,
      'offscreen',
      '允许场外 NPC 行动（玩家不在场时，NPC 也可按自身诉求行动）',
      c.offscreen !== false,
      (checked) =>
        change((a) => {
          a.offscreen = checked;
          if (a.book) a.book.events = [];
          a.message = '已保存';
        }),
    );

    el('h4', p, '当前生效提示词');
    const presetNow = prompts(s);
    const previewBox = el('details', p);
    el('summary', previewBox, '提示词模块预览（A–E，默认折叠）');
    const preSys = el('pre', previewBox);
    preSys.textContent = Object.keys(defaults)
      .map((n) => `【${n}】\n${presetNow[n] || defaults[n]}`)
      .join('\n\n');
    const dataDetails = el('details', previewBox);
    el('summary', dataDetails, '已授权资料预览（可能含剧透与敏感内容，默认折叠）');
    const preData = el('pre', dataDetails);
    try {
      const data = snapshot(s);
      const rr = recommend(s, data);
      const payload = build(rr, data.rows, presetNow, route(x, rr));
      preData.textContent = payload.messages[1].content.slice(0, 4000);
    } catch (e) {
      preData.textContent = '无法预览：' + safeError(e);
    }

    const edit = el('details', p);
    el('summary', edit, '编辑提示词模块（A–E）');
    const moduleInputs = {};
    for (const name of Object.keys(defaults)) {
      const l = el('label', edit);
      l.className = 'sb-field';
      el('span', l, name).className = 'sb-label';
      const ta = el('textarea', l);
      ta.rows = 3;
      ta.dataset.module = name;
      ta.value = presetNow[name] ?? defaults[name];
      moduleInputs[name] = ta;
    }
    const draft = () => {
      const out = {};
      for (const n of Object.keys(defaults)) {
        const v = moduleInputs[n].value;
        if (v.trim() && !clean(v)) throw Error('提示词包含不安全内容');
        out[n] = v;
      }
      return out;
    };
    const saveRow = el('div', edit);
    saveRow.className = 'sb-btn-row';
    button(saveRow, '保存全局', () => {
      const d = draft();
      change((a) => {
        put(s.gk, d);
        if (a.book) a.book.events = [];
        a.message = '提示词已保存（全局）';
      });
    });
    button(saveRow, '覆盖本卡', () => {
      const d = draft();
      change((a) => {
        put(s.pk, d);
        if (a.book) a.book.events = [];
        a.message = '提示词已保存（本卡）';
      });
    });
    button(saveRow, '取消本卡覆盖', () =>
      change((a) => {
        localStorage.removeItem(s.pk);
        if (a.book) a.book.events = [];
        a.message = '已取消本卡覆盖';
      }),
    );
    button(saveRow, '提示词恢复默认', () =>
      change((a) => {
        localStorage.removeItem(s.pk);
        put(s.gk, { ...defaults });
        if (a.book) a.book.events = [];
        a.message = '提示词已恢复默认';
      }),
    );

    const startRow = el('div', p);
    startRow.className = 'sb-start';
    button(startRow, '开始规划', () => startPlanning(s), { primary: true });
    el('p', p, '点击“开始规划”后会弹窗确认：列出将发送的已授权资料，并提示将消耗 1 次请求。').className =
      'sb-small';
  }

  // ---------------- 资料授权 ----------------
  function panelPermission(p) {
    el('p', p, '选择允许导演阅读的资料。逐项关闭后，对应内容不会出现在发送给导演的请求中。');
    const permNow = permOf(c);
    const setPerm = (keyName, checked) =>
      change((a) => {
        a.perm = { ...permOf(a), [keyName]: checked };
        delete a.book;
        delete a.last;
        delete a.actual;
        a.message = '授权已更新';
      });
    checkbox(
      p,
      'p_chatText',
      '当前聊天正文（默认关闭；打开前会显示敏感内容警告）',
      permNow.chatText,
      (checked, n) => {
        if (checked) {
          const ok = confirm(
            '⚠ 敏感内容警告：当前聊天正文可能包含露骨、私密或敏感细节，并将发送到你选择的 API 服务商。\n确认允许导演阅读当前聊天正文？',
          );
          if (!ok) {
            n.checked = false;
            return;
          }
        }
        change((a) => {
          a.perm = { ...permOf(a), chatText: checked };
          delete a.book;
          delete a.last;
          delete a.actual;
          a.message = '授权已更新';
        });
      },
    );
    el('h4', p, 'Yuzuki 摘要（只读现成摘要；不调用它的生成、向量化或内置导演）');
    const data = snapshot(s);
    if (data.missing?.length)
      el(
        'p',
        p,
        `检测到缺失资料表：${data.missing.join('、')}。可在下方手动补充，或确认 Yuzuki 当前存档已开启。`,
      ).className = 'sb-warn';
    else if (!data.ok)
      el('p', p, '未匹配到 Yuzuki 当前存档快照，仅使用其他已授权资料或手动补充。').className = 'sb-warn';
    if (data.double)
      el('p', p, '⚠ 检测到 Yuzuki 内置导演已开启，请自行确认是否双导演。').className = 'sb-warn';
    const yGroup = el('div', p);
    yGroup.className = 'sb-checks';
    for (const [keyName, label] of [
      ['floor', '逐楼摘要（剧情摘要总开关）'],
      ['main', '主线摘要'],
      ['branch', '支线摘要'],
      ['summary25', '25楼小结'],
      ['summary100', '100楼大结'],
      ['characters', '角色档案'],
      ['world', '世界设定'],
    ])
      checkbox(yGroup, 'p_' + keyName, label, permOf(c)[keyName], (checked) => setPerm(keyName, checked));
    el('h4', p, '其他资料');
    for (const [keyName, label] of [
      ['card', '当前角色卡描述'],
      ['persona', '玩家 persona'],
      ['notes', '已有导演手记'],
      ['lines', '未解决故事线'],
      ['blocks', '消息内显式摘要区块（<Memory>）'],
    ])
      checkbox(p, 'p_' + keyName, label, permOf(c)[keyName], (checked) => setPerm(keyName, checked));

    // Worldbook
    el('h4', p, '世界书');
    checkbox(p, 'p_worldbook', '允许导演阅读选中的世界书条目', permOf(c).worldbook, (checked) =>
      setPerm('worldbook', checked),
    );
    if (!wbTried) {
      wbTried = true;
      wbLoading = true;
      setTimeout(() => {
        if (live) ensureWorldbooks().catch(() => {});
      }, 0);
    } else if (!wbNames.length) {
      wbNames = detectWorldbookNames(ctx());
    }
    const onBooks = wbNames.filter((n) => c.worldbook?.books?.[n]?.on).length;
    el(
      'p',
      p,
      wbLoading ? '正在读取世界书…' : `已授权世界书 ${onBooks} / ${wbNames.length}（勾选与条目改动立即保存）`,
    ).className = 'sb-small';
    const wbBtns = el('div', p);
    wbBtns.className = 'sb-btn-row';
    button(wbBtns, '刷新世界书列表', () => {
      wbErrors.clear();
      return ensureWorldbooks(true);
    });
    const listBox = el('div', p);
    listBox.className = 'sb-wb-list';
    if (!wbNames.length) el('p', listBox, '未发现宿主世界书列表（宿主未提供接口或未创建世界书）。');
    for (const name of wbNames) {
      const state = c.worldbook?.books?.[name] || { on: false, off: [] };
      const wbRow = el('div', listBox);
      wbRow.className = 'sb-wb-book';
      const headRow = el('div', wbRow);
      headRow.className = 'sb-wb-head';
      checkbox(headRow, 'wb_' + name, name, !!state.on, (checked) =>
        change((a) => {
          a.worldbook ??= { books: {} };
          a.worldbook.books[name] = { ...(a.worldbook.books[name] || { off: [] }), on: checked };
          if (checked) a.perm = { ...permOf(a), worldbook: true };
          delete a.book;
          delete a.last;
          delete a.actual;
          a.message = '世界书授权已更新';
        }),
      );
      button(headRow, wbOpen === name ? '收起条目' : '展开条目', () => {
        wbOpen = wbOpen === name ? '' : name;
        mount();
      });
      const err = wbErrors.get(name);
      if (err) el('p', wbRow, `读取失败：${err}`).className = 'sb-warn';
      if (wbOpen === name) {
        const box = el('div', wbRow);
        box.className = 'sb-wb-entries';
        const book = wbCache.get(name);
        if (!book) el('p', box, wbLoading ? '读取中…' : '尚未读取到条目。');
        else if (!book.entries.length) el('p', box, '该书没有可读取条目（或全部已禁用）。');
        else {
          const off = new Set((state.off || []).map(String));
          const allOn = book.entries.every((e) => !off.has(String(e.uid)));
          checkbox(box, 'wb_all_' + name, '全选', allOn, (checked) =>
            change((a) => {
              a.worldbook ??= { books: {} };
              const cur = a.worldbook.books[name] || { on: false, off: [] };
              a.worldbook.books[name] = {
                ...cur,
                off: checked ? [] : book.entries.map((e) => String(e.uid)),
              };
              delete a.book;
              delete a.last;
              delete a.actual;
              a.message = '世界书条目已更新';
            }),
          );
          for (const e of book.entries) {
            const desc =
              (e.comment ? `${e.comment}｜` : '') +
              (e.content.length > 36 ? e.content.slice(0, 36) + '…' : e.content);
            checkbox(box, `wb_${name}_${e.uid}`, desc, !off.has(String(e.uid)), (checked) =>
              change((a) => {
                a.worldbook ??= { books: {} };
                const cur = a.worldbook.books[name] || { on: true, off: [] };
                const set = new Set((cur.off || []).map(String));
                if (checked) set.delete(String(e.uid));
                else set.add(String(e.uid));
                a.worldbook.books[name] = { ...cur, off: [...set] };
                delete a.book;
                delete a.last;
                delete a.actual;
                a.message = '世界书条目已更新';
              }),
            );
          }
        }
      }
    }

    const totalChars = data.rows.reduce((n, r) => n + r.text.length, 0);
    const sysChars = Object.keys(defaults).reduce((n, n2) => n + (prompts(s)[n2] || '').length, 0);
    el(
      'p',
      p,
      `当前授权资料约 ${totalChars} 字；内置提示词约 ${sysChars} 字（粗略字符估算，不是精确 token）。`,
    ).className = 'sb-small';
    el('h4', p, '手动补充与排除');
    field(p, 'manual', '手动补充 / 手动导入摘要（请注明来源）', {
      type: 'textarea',
      rows: 3,
      placeholder: 'Yuzuki 表缺失时可在这里粘贴摘要或纠正，例如：来源：主线摘要；某楼层事件…',
    });
    field(p, 'exclude', '排除词（每行一项，匹配到的资料不发送）', {
      type: 'textarea',
      rows: 2,
      placeholder: '例如：某个角色名或关键词',
    });
  }

  // ---------------- 控制台 ----------------
  function panelConsole(p) {
    const data = snapshot(s);
    const kv = el('div', p);
    kv.className = 'sb-kv';
    const line = (label, value) => {
      const row = el('div', kv);
      row.className = 'sb-kv-row';
      el('span', row, label).className = 'sb-k';
      el('span', row, value).className = 'sb-v';
    };
    const charName =
      x.groupId != null && x.groupId !== ''
        ? `群组 ${x.groupId}`
        : x.characters?.[x.characterId]?.name || '角色';
    line(
      '当前存档',
      `${charName} · 聊天 ${x.getCurrentChatId?.() || x.chatId || '当前'} · ${x.chat.length} 条消息 / ${replyCount(x.chat)} 个有效回复`,
    );
    const ranges = [
      ...new Set(data.rows.filter((r) => r.a != null && r.b != null).map((r) => `[${r.a},${r.b})`)),
    ].slice(-8);
    line('摘要覆盖范围', ranges.length ? ranges.join(' ') : '无（或未匹配 Yuzuki 快照）');
    if (data.missing?.length) line('缺失资料表', data.missing.join('、'));
    line('下一次触发点', nextTrigger(c, x, data));
    const bucket = Math.floor(Math.max(0, replyCount(x.chat) - 1) / 100);
    line(
      '请求预算',
      `已占用 ${c.ledger.length}/${c.total} 次 · 本百回复桶自动 ${c.ledger.filter((e) => e.type === '自动' && e.bucket === bucket).length}/${c.per100}`,
    );

    el('h4', p, '故事线');
    const lines = c.book?.lines || [];
    if (!lines.length) el('p', p, '暂无故事线（先开始一次规划）。');
    const groups = [
      ['活跃 / 待收束', (l) => ['活跃', '待收束', '候选'].includes(l.status)],
      ['暂挂线', (l) => l.status === '暂挂'],
      ['封存线（已结 / 作废）', (l) => ['已结', '作废'].includes(l.status)],
    ];
    for (const [title, test] of groups) {
      const list = lines.filter(test);
      if (!list.length) continue;
      el('h5', p, `${title}（${list.length}）`);
      for (const l of list) {
        const card = el('div', p);
        card.className = 'sb-line';
        const top = el('div', card);
        top.className = 'sb-line-top';
        el(
          'strong',
          top,
          `${l.id} · ${l.status}${l.pending ? ' · 待核实' : ''}${l.reopened ? ' · 已重开' : ''}`,
        );
        if (['已结', '作废', '暂挂'].includes(l.status))
          button(top, '重开', () =>
            change((a) => {
              if (reopenLine(a, l.id)) a.message = '故事线已重开，待新证据核实';
            }),
          );
        el(
          'p',
          card,
          `问题：${l.question || '—'}\n诉求：${l.wants || '—'}\n证据：${l.evidence || '—'}\n触发：${l.when || '—'}　收束：${l.end || '—'}${
            l.answer ? `\n答案：${l.answer}` : ''
          }${l.effect ? `\n后果：${l.effect}` : ''}`,
        ).className = 'sb-line-body';
      }
    }
    if (c.cut?.length) {
      el('h5', p, '封存的过程关键词');
      const box = el('div', p);
      box.className = 'sb-btn-row';
      for (const w of c.cut)
        button(box, `重开 · ${w}`, () =>
          change((a) => {
            a.cut = a.cut.filter((v) => v !== w);
            a.message = '已重开封存词';
          }),
        );
    }

    el('h4', p, '候选事件');
    const evs = c.book?.events || [];
    if (!evs.length) el('p', p, '暂无候选事件。');
    for (const item of evs) {
      const e = item.spec || {};
      const box = el('div', p);
      box.className = 'sb-event';
      el(
        'div',
        box,
        `${e.id} · ${e.kind} · 场景「${e.scene}」· 剩余 ${item.left}${
          e.after != null ? ` · 等待 ${e.after}` : ''
        }${e.window != null ? ` · 窗口 ${e.window}` : ''}`,
      );
      el(
        'p',
        box,
        e.kind === '现场'
          ? `${e.subject}${e.change}。`
          : e.actor
            ? `${e.actor} ${e.object} → ${e.who}`
            : `${e.who}`,
      );
      const meta = [
        e.cause && `前因：${e.cause}`,
        e.actors && `动机者：${e.actors}`,
        e.condition && `现实条件：${e.condition}`,
        e.interface && `可行动接口：${e.interface}`,
        e.close && `收束：${e.close}`,
        e.aftermath && `未接住：${e.aftermath}`,
      ].filter(Boolean);
      if (meta.length) el('p', box, meta.join('\n')).className = 'sb-small';
    }
    if (c.decisions?.length)
      el(
        'p',
        p,
        '本轮判断：' + c.decisions.map((d) => `${d.id || '事件'}→${d.reason}`).join('；'),
      ).className = 'sb-small';
    if (c.book?.rejected?.length)
      el('p', p, '已拦截候选：' + c.book.rejected.join('；')).className = 'sb-warn';
    line('实际注入正文', c.actual || '（本轮无，或尚未到注入时机）');
    const fail = [...c.ledger].reverse().find((e) => !['已完成', '后台规划中', '已占用'].includes(e.status));
    line(
      '最近一次失败原因',
      fail
        ? `${fail.status}${fail.diag?.message && fail.diag.message !== fail.status ? `（${fail.diag.message}）` : ''} · ${new Date(
            fail.at || 0,
          ).toLocaleString()}`
        : '无',
    );

    el('h4', p, '诊断信息（脱敏）');
    const latest = [...c.ledger].reverse().find((e) => e.diag);
    const dpre = el('pre', p);
    dpre.textContent = latest ? JSON.stringify(latest.diag, null, 2) : '暂无模型响应诊断。';
    const rawBox = el('pre', p);
    rawBox.hidden = true;
    rawBox.textContent = '';
    const diagBtn = el('div', p);
    diagBtn.className = 'sb-btn-row';
    button(diagBtn, '查看本次原始回复（临时）', () => {
      rawBox.hidden = !rawBox.hidden;
      const info = recentRaw.get(k);
      rawBox.textContent = info
        ? info.raw
        : '（本次会话没有可查看的原始回复；刷新后不保留，除非你主动保存诊断。）';
    });
    button(diagBtn, '保存诊断', () =>
      change((a) => {
        const info = recentRaw.get(k);
        a.savedDiag = { savedAt: Date.now(), diag: latest?.diag || {}, raw: info?.raw ?? '' };
        a.message = '诊断已保存（含原始回复，请自行决定是否分享）';
      }),
    );
    if (c.savedDiag)
      button(diagBtn, '清除已保存诊断', () =>
        change((a) => {
          delete a.savedDiag;
          a.message = '已清除保存的诊断';
        }),
      );
    if (c.savedDiag) {
      const sp = el('pre', p);
      sp.textContent =
        `已保存诊断（${new Date(c.savedDiag.savedAt).toLocaleString()}）：\n` +
        JSON.stringify({ diag: c.savedDiag.diag, raw: c.savedDiag.raw }, null, 2);
    }
    el(
      'p',
      p,
      '默认不保存完整回复；诊断只记录 HTTP、finish_reason、usage、解析阶段与是否截断。原始回复仅保存在当前页面内存，刷新即消失；只有你点击“保存诊断”才会连同原始回复写入本地。',
    ).className = 'sb-small';

    const usage = el('details', p);
    el('summary', usage, `请求账本 · 次数与用量（${c.ledger.length} 次）`);
    const bill = el('pre', usage);
    bill.textContent = JSON.stringify(
      c.ledger.map((e) => ({
        type: e.type,
        n: e.n,
        end: e.end,
        at: new Date(e.at || 0).toLocaleString(),
        status: e.status,
        model: e.model,
        usage: e.usage || '未知',
        diag: e.diag || null,
      })),
      null,
      2,
    );

    el('h4', p, '操作');
    const actions = el('div', p);
    actions.className = 'sb-btn-row';
    button(actions, '立即重新规划', () => startPlanning(s), { primary: true });
    button(actions, c.away ? '恢复' : '导演离场', () =>
      change((a) => {
        if (a.away) resume(a, ctx().chat, identity(ctx().chat));
        else pause(a, ctx().chat);
      }),
    );
    const cutRow = el('div', p);
    cutRow.className = 'sb-field';
    const cutInput = el('input', cutRow);
    cutInput.placeholder = '过程关键词，例如 对口供';
    cutInput.name = 'cutWord';
    button(cutRow, '手动封存', () => {
      const w = clean(cutInput.value || '');
      if (!w) return notice(k, '请输入要封存的关键词');
      change((a) => {
        a.cut = [...new Set([...(a.cut || []), w])];
        if (a.book) a.book.events = [];
        a.message = '已封存过程关键词';
      });
    });
  }

  // ---------------- API ----------------
  function panelApi(p) {
    el(
      'p',
      p,
      '独立连接使用 OpenAI 兼容 Chat Completions。API 密钥默认只保存在本机浏览器中（刷新页面后仍可用）；界面只显示掩码，不上传到插件服务器，也不会写进方案、导出设置或请求诊断。共用设备可关闭下方“在本机记住密钥”。',
    ).className = 'sb-small';
    const linkRow = el('div', p);
    linkRow.className = 'sb-radios';
    for (const val of ['跟随', '独立']) {
      const l = el('label', linkRow);
      l.className = 'sb-radio';
      const n = el('input', l);
      n.type = 'radio';
      n.name = 'link';
      n.value = val;
      n.checked = c.link === val;
      el('span', l, val === '跟随' ? '跟随酒馆 API' : '使用独立 API');
      n.addEventListener('change', () => {
        if (!n.checked) return;
        if (scope()?.k !== k) return mount(false);
        change((a) => {
          a.link = val;
          a.message = '连接方式已保存';
        });
      });
    }
    if (c.link !== '独立') {
      let dest;
      try {
        const t = route(x, c);
        dest = `${t.chat_completion_source} · ${t.model}`;
      } catch (e) {
        dest = safeError(e);
      }
      el('p', p, `当前跟随酒馆 API：${dest}。使用宿主连接与同源端点，不复制正文预设。`);
      return;
    }
    const schemes = readSchemes();
    const grid = el('div', p);
    grid.className = 'sb-grid';

    const schemeRow = el('div', grid);
    schemeRow.className = 'sb-field';
    el('span', schemeRow, '已保存方案').className = 'sb-label';
    const schemeSel = el('select', schemeRow);
    schemeSel.name = 'scheme';
    schemeSel.setAttribute('aria-label', '已保存方案');
    schemeSel.add(new Option('（未选择）', ''));
    for (const sc of schemes) schemeSel.add(new Option(`${sc.name} · ${sc.model || '未填模型'}`, sc.name));
    schemeSel.value = c.scheme || '';
    if (schemeSel.value !== (c.scheme || '')) schemeSel.value = '';
    schemeSel.addEventListener('change', () => {
      if (scope()?.k !== k) return mount(false);
      const sc = readSchemes().find((v) => v.name === schemeSel.value);
      if (!sc) return;
      change((a) => {
        a.scheme = sc.name;
        a.provider = sc.provider;
        a.url = sc.url;
        a.model = sc.model;
        a.link = '独立';
        a.message = `已载入方案：${sc.name}`;
      });
    });

    field(grid, 'provider', '服务商预设', {
      type: 'select',
      options: providers.map((v) => ({ value: v.id, label: v.name })),
      onChange: (val) => {
        if (scope()?.k !== k) return mount(false);
        change((a) => {
          const pr = providerById(val);
          a.provider = val;
          if (pr.url) a.url = pr.url;
          a.message = '已选择服务商预设，可自行修改地址';
        });
      },
    });
    field(grid, 'url', 'Base URL', {
      placeholder: 'https://example.com/v1',
      onChange: (val) => {
        if (scope()?.k !== k) return mount(false);
        if (val && /[?#@]/.test(val)) return notice(k, '地址不能包含查询参数、锚点或凭据');
        change((a) => {
          a.url = val.trim();
          a.message = '已保存地址';
        });
      },
    });
    field(grid, 'model', '模型 ID（可手填）', {
      placeholder: '拉取模型失败也可直接输入模型 ID',
      onChange: (val) => {
        if (scope()?.k !== k) return mount(false);
        change((a) => {
          a.model = val.trim();
          a.message = '模型已保存';
        });
      },
    });

    const keyRow = el('div', grid);
    keyRow.className = 'sb-field';
    el('span', keyRow, 'API 密钥（本机保存，仅显示掩码）').className = 'sb-label';
    const secret = el('input', keyRow);
    secret.type = 'password';
    secret.name = 'apiKey';
    secret.autocomplete = 'new-password';
    const keyState = el('span', keyRow);
    keyState.className = 'sb-small';
    let baseNow = '';
    try {
      baseNow = endpoint(c.url);
    } catch {}
    const tokNow = baseNow ? secrets.get(baseNow) : '';
    const remembers = rememberKey();
    const storedNow = tokNow && storedKeyOf(baseNow) === tokNow;
    secret.placeholder = tokNow
      ? storedNow
        ? `已保存（掩码 ${maskKey(tokNow)}）· 刷新后仍可用`
        : `已设置（掩码 ${maskKey(tokNow)}）· 仅本页有效`
      : remembers
        ? '输入后按回车或移开焦点保存到本机浏览器'
        : '输入后按回车或移开焦点（仅本页内存）';
    keyState.textContent = tokNow
      ? `当前密钥掩码：${maskKey(tokNow)}${storedNow ? '（已保存在本机浏览器）' : '（仅本页内存，未写入本机）'}`
      : '未设置';
    secret.addEventListener('change', () => {
      const raw = secret.value.trim().replace(/^Bearer\s+/i, '');
      if (!raw) return;
      try {
        const base = endpoint(c.url);
        secrets.set(base, raw);
        const kept = persistSecrets();
        secret.value = '';
        if (!rememberKey()) {
          apiHint = '已关闭“在本机记住密钥”：密钥仅保存在当前页面内存，刷新后需重填。';
          apiHintKind = 'ok';
        } else if (kept) {
          apiHint = `密钥已保存在本机浏览器（掩码 ${maskKey(raw)}），刷新页面后仍可使用；界面只显示掩码。`;
          apiHintKind = 'ok';
        } else {
          apiHint = '浏览器拒绝写入本地存储，密钥仅保存在当前页面内存，刷新后需重填。';
          apiHintKind = 'error';
        }
        mount();
      } catch {
        secret.value = '';
        apiHint = '请先填写有效的 Base URL';
        apiHintKind = 'error';
        mount();
      }
    });

    const rememberLabel = el('label', p);
    rememberLabel.className = 'sb-check';
    const rememberBox = el('input', rememberLabel);
    rememberBox.type = 'checkbox';
    rememberBox.name = 'rememberKey';
    rememberBox.checked = remembers;
    el(
      'span',
      rememberLabel,
      '在本机记住密钥（刷新页面后仍可用；只存于当前浏览器，不上传，也不写进方案或导出）',
    );
    rememberBox.addEventListener('change', () => {
      if (scope()?.k !== k) return mount(false);
      try {
        put(rememberKeyPref(), rememberBox.checked);
      } catch {}
      if (!rememberBox.checked) {
        try {
          localStorage.removeItem(keysKey());
        } catch {}
        apiHint = '已关闭本机保存：密钥已从本机清除，当前页面仍可用，刷新后需重填。';
        apiHintKind = 'ok';
      } else {
        const ok = persistSecrets();
        apiHint = ok
          ? secrets.size
            ? '已开启本机保存，当前页面的密钥已写入本机浏览器。'
            : '已开启本机保存；输入密钥后会自动写入本机浏览器。'
          : '已开启本机保存，但浏览器拒绝写入本地存储，密钥只能在当前页面内存中使用。';
        apiHintKind = ok ? 'ok' : 'error';
      }
      mount();
    });

    const modelRow = el('div', grid);
    modelRow.className = 'sb-field';
    el('span', modelRow, '选择已拉取的模型').className = 'sb-label';
    const models = el('select', modelRow);
    models.setAttribute('aria-label', '可用模型');
    models.name = 'modelSelect';
    let readyModels = [];
    try {
      readyModels = modelLists.get(endpoint(c.url)) || [];
    } catch {}
    models.add(new Option(readyModels.length ? '请选择模型' : '先填写 Base URL 与密钥后拉取模型', ''));
    if (readyModels.length) {
      models.replaceChildren(new Option('请选择模型', ''), ...readyModels.map((v) => new Option(v, v)));
      if (readyModels.includes(c.model)) models.value = c.model;
      models.hidden = false;
    } else {
      models.hidden = true;
    }
    models.addEventListener('change', () => {
      if (!models.value) return;
      if (scope()?.k !== k) return mount(false);
      change((a) => {
        a.model = models.value;
        a.message = '模型已保存';
      });
    });

    const hint = el('p', p);
    hint.className = 'sb-hint ' + (apiHintKind === 'error' ? 'sb-warn' : apiHintKind === 'ok' ? 'sb-ok' : '');
    hint.textContent = apiHint || '';

    button(p, '拉取模型', async () => {
      let base;
      try {
        base = endpoint(c.url);
      } catch (e) {
        apiHint = e.message;
        apiHintKind = 'error';
        return mount();
      }
      const tok = secrets.get(base);
      if (!tok) {
        apiHint = '请先填写并保存 API 密钥';
        apiHintKind = 'error';
        return mount();
      }
      apiHint = '正在获取模型…';
      apiHintKind = '';
      mount();
      try {
        const ids = await fetchModels(base, tok, { timeout: 20 });
        modelLists.set(base, ids);
        apiHint = ids.length ? `已加载 ${ids.length} 个模型` : '未返回模型列表，可直接手填模型 ID';
        apiHintKind = ids.length ? 'ok' : 'error';
      } catch (e) {
        apiHint = `拉取模型失败：${e.message}`;
        apiHintKind = 'error';
      }
      if (shown === k) mount();
    });

    const nameRow = el('div', grid);
    nameRow.className = 'sb-field';
    el('span', nameRow, '新方案名称').className = 'sb-label';
    const nameInput = el('input', nameRow);
    nameInput.name = 'schemeName';
    nameInput.placeholder = '例如：DeepSeek 导演';
    const btnRow = el('div', p);
    btnRow.className = 'sb-btn-row';
    button(btnRow, '保存当前方案', () => {
      if (!c.scheme) return notice(k, '请先填写新方案名称并用“保存为新方案”');
      const list = readSchemes();
      const sc = sanitizeScheme({ name: c.scheme, provider: c.provider, url: c.url, model: c.model });
      const i = list.findIndex((v) => v.name === c.scheme);
      if (i >= 0) list[i] = sc;
      else list.push(sc);
      put(schemesKey(), list);
      change((a) => {
        a.message = '方案已保存（不含密钥）';
      });
    });
    button(btnRow, '保存为新方案', () => {
      const name = (nameInput.value || '').trim().slice(0, 40);
      if (!name) return notice(k, '请先填写新方案名称');
      const list = readSchemes();
      const sc = sanitizeScheme({ name, provider: c.provider, url: c.url, model: c.model });
      const i = list.findIndex((v) => v.name === name);
      if (i >= 0) list[i] = sc;
      else list.push(sc);
      put(schemesKey(), list);
      change((a) => {
        a.scheme = name;
        a.message = '方案已保存（不含密钥）';
      });
    });
    button(btnRow, '删除当前方案', () => {
      if (!c.scheme) return notice(k, '当前没有选中的方案');
      put(
        schemesKey(),
        readSchemes().filter((v) => v.name !== c.scheme),
      );
      change((a) => {
        a.scheme = '';
        a.message = '方案已删除';
      });
    });
    button(btnRow, '清除本机密钥', () => {
      secrets.clear();
      try {
        localStorage.removeItem(keysKey());
      } catch {}
      apiHint = '已清除本机与当前页面内存中的密钥';
      apiHintKind = 'ok';
      mount();
    });
    el(
      'p',
      p,
      '密钥默认保存在本机浏览器（localStorage）中，界面只显示掩码；方案与导出设置不包含密钥。模型列表拉取失败时仍可在上方手填模型 ID。',
    ).className = 'sb-small';
  }

  // ---------------- 插件设置 ----------------
  function panelSettings(p) {
    el('h4', p, '预算与触发');
    const grid = el('div', p);
    grid.className = 'sb-grid';
    field(grid, 'mode', '触发模式', { type: 'select', options: ['手动', '联动', '间隔'] });
    field(grid, 'total', '本聊天总上限（次）', { type: 'number', min: 0, max: 99999, step: 1 });
    field(grid, 'per100', '每百回复自动上限（次）', { type: 'number', min: 0, max: 100, step: 1 });
    field(grid, 'interval', '间隔：每 N 个有效回复', { type: 'number', min: 1, max: 9999, step: 1 });
    field(grid, 'gap', '最少间隔（有效回复）', { type: 'number', min: 0, max: 9999, step: 1 });
    field(grid, 'input', '输入预算（UTF-8 字节 + 128）', { type: 'number', min: 1, max: 200000, step: 100 });
    field(grid, 'output', '输出 token 上限', { type: 'number', min: 1, max: 16000, step: 50 });
    field(grid, 'timeout', '超时（秒）', { type: 'number', min: 1, max: 300, step: 1 });
    field(grid, 'temp', '温度', { type: 'number', min: 0, max: 2, step: 0.1 });
    field(grid, 'recent', '补带最近消息的摘要（条）', { type: 'number', min: 0, max: 50, step: 1 });
    field(grid, 'limit', '正文提示最大字数', { type: 'number', min: 0, max: 200, step: 1 });
    checkbox(p, 'debug', '调试开关（控制台显示更多诊断细节）', !!c.debug, (checked) =>
      change((a) => {
        a.debug = checked;
        a.message = '已保存';
      }),
    );
    el(
      'p',
      p,
      '只统计请求次数与接口报告的 prompt/completion 用量；不显示输入输出单价，费用请自行查看服务商账单。',
    ).className = 'sb-small';

    el('h4', p, '导入 / 导出（脱敏）');
    const area = el('textarea', p);
    area.name = 'settingsExport';
    area.rows = 5;
    area.placeholder = '导出的设置 JSON（不含 API 密钥、手动补充、聊天资料和请求账本）';
    const ioRow = el('div', p);
    ioRow.className = 'sb-btn-row';
    button(ioRow, '导出设置（脱敏）', () => {
      area.value = JSON.stringify(exportSettings(c, prompts(s), readSchemes()), null, 2);
    });
    button(ioRow, '导入设置', () => {
      let data;
      try {
        data = JSON.parse(area.value);
      } catch {
        return notice(k, '设置 JSON 解析失败');
      }
      const applied = importSettings({ ...c }, data, () => {});
      change((a) => {
        const { prompts: _p, schemes: _s, ...rest } = applied;
        Object.assign(a, rest);
        delete a.prompts;
        delete a.schemes;
        delete a.book;
        delete a.last;
        delete a.actual;
        a.message = '已导入设置';
      });
      if (applied.prompts) {
        put(s.gk, applied.prompts);
        localStorage.removeItem(s.pk);
      }
      if (applied.schemes) put(schemesKey(), normalizeSchemes(applied.schemes));
    });
    button(ioRow, '恢复默认', () => {
      if (
        !confirm('恢复默认会重置设置、风格与提示词模块，并清除当前手记（不影响 Yuzuki 与聊天数据）。继续？')
      )
        return;
      put(s.gk, { ...defaults });
      localStorage.removeItem(s.pk);
      change((a) => {
        const d = initial();
        for (const keyName of [
          'mode',
          'total',
          'per100',
          'interval',
          'gap',
          'input',
          'output',
          'timeout',
          'temp',
          'recent',
          'limit',
          'genre',
          'reference',
          'pace',
          'frequency',
          'romance',
          'offscreen',
          'debug',
        ])
          a[keyName] = d[keyName];
        a.tags = [];
        a.perm = { ...defaultPerm };
        a.worldbook = { books: {} };
        a.base = ctx().chat.length;
        delete a.book;
        delete a.last;
        delete a.actual;
        a.message = '已恢复默认';
      });
    });
  }

  if (activeTab === 'director') panelDirector(panel);
  else if (activeTab === 'permission') panelPermission(panel);
  else if (activeTab === 'console') panelConsole(panel);
  else if (activeTab === 'api') panelApi(panel);
  else panelSettings(panel);

  const newList = root.querySelector('.sb-wb-list');
  if (newList) newList.scrollTop = wbScroll;
  const restore = () => {
    root.scrollTop = prevScroll;
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
    if (activeName) {
      const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(activeName) : activeName;
      const target = root.querySelector('[name="' + escaped + '"], [data-tab="' + escaped + '"]');
      if (target && activeName.startsWith('tag_')) target.focus({ preventScroll: true });
    }
  };
  restore();
  requestAnimationFrame(restore);
  setTimeout(restore, 0);
  if (activeTab === 'permission' && !wbTried) {
    wbTried = true;
    wbLoading = true;
    setTimeout(() => {
      if (live) ensureWorldbooks().catch(() => {});
    }, 0);
  }
  status();
}

function init() {
  const x = ctx(),
    container = document.querySelector('#extensions_settings2,#extensions_settings');
  if (
    !container ||
    !x.accountStorage ||
    !x.setExtensionPrompt ||
    !x.eventSource ||
    !x.eventTypes ||
    !x.getRequestHeaders
  )
    return;
  account = x.accountStorage.getItem(id) || crypto.randomUUID();
  x.accountStorage.setItem(id, account);
  // 从本机浏览器恢复已保存的 API 密钥（只用于独立连接；不进入方案、导出或聊天记录）。
  secrets.clear();
  if (rememberKey()) {
    try {
      const raw = JSON.parse(localStorage.getItem(keysKey()) ?? 'null');
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [base, token] of Object.entries(raw)) {
          if (typeof base === 'string' && base && typeof token === 'string' && token)
            secrets.set(base, token);
        }
      }
    } catch {}
  } else {
    try {
      localStorage.removeItem(keysKey());
    } catch {}
  }
  // 界面字体（TsangerYuYangT W03）：style.css 里已有 @import，但字体 CDN 会对带本地
  // Referer 的请求返回 204，这里再以 no-referrer 挂一份只含 @font-face 的样式表确保生效；
  // 加载失败时由 CSS 字体栈自动回退系统字体，不影响功能。
  if (!document.getElementById(id + '-font')) {
    const fontLink = document.createElement('link');
    fontLink.id = id + '-font';
    fontLink.rel = 'stylesheet';
    fontLink.href = 'https://fontsapi.zeoseven.com/476/main/result.css';
    fontLink.referrerPolicy = 'no-referrer';
    document.head.appendChild(fontLink);
  }
  root = el('div', document.body);
  root.id = id;
  root.className = 'sb-root sb-overlay';
  root.hidden = true;
  function installMenuEntry() {
    const menu = document.getElementById('extensionsMenu');
    if (!menu) return false;
    if (document.getElementById(id + '-entry')) return true;
    menuEntry = document.createElement('div');
    menuEntry.id = id + '-entry';
    menuEntry.className = 'extension_container interactable';
    menuEntry.innerHTML =
      '<div class="list-group-item flex-container flexGap5 interactable" role="button" tabindex="0"><div class="fa-fw fa-solid fa-wand-magic-sparkles extensionsMenuExtensionButton"></div><span>无声频段 · 长篇导演</span></div>';
    const open = (event) => {
      event.preventDefault();
      event.stopPropagation();
      togglePanel();
      menu.classList.remove('show');
    };
    menuEntry.onclick = open;
    menuEntry.querySelector('.list-group-item').onkeydown = (event) => {
      if (event.key === 'Enter' || event.key === ' ') open(event);
    };
    menu.insertBefore(menuEntry, menu.firstChild);
    return true;
  }
  installMenuEntry();
  menuRetryTimer = window.setInterval(() => {
    if (installMenuEntry()) {
      clearInterval(menuRetryTimer);
      menuRetryTimer = undefined;
    }
  }, 500);
  menuObserver = new MutationObserver(() => installMenuEntry());
  menuObserver.observe(document.body, { childList: true, subtree: true });
  listeners.push(() => {
    if (menuRetryTimer) clearInterval(menuRetryTimer);
    menuObserver?.disconnect();
    document.getElementById(id + '-entry')?.remove();
  });
  const onEscape = (event) => {
    if (event.key !== 'Escape' || root.hidden) return;
    const t = event.target;
    if (
      t &&
      typeof t.closest === 'function' &&
      t.closest('input, textarea, select, [contenteditable="true"]')
    )
      return;
    closePanel();
  };
  document.addEventListener('keydown', onEscape);
  listeners.push(() => document.removeEventListener('keydown', onEscape));
  window.silentBandDirectorIntercept = intercept;
  function on(name, fn) {
    const event = x.eventTypes[name];
    if (event) {
      const guarded = (...args) => {
        try {
          fn(...args);
        } catch {
          try {
            clear();
          } catch {}
        }
      };
      x.eventSource.on(event, guarded);
      listeners.push(() => x.eventSource.removeListener(event, guarded));
    }
  }
  on('CHAT_CHANGED', () => {
    epoch++;
    clear();
    clearTimeout(timer);
    mount(false);
    schedule();
  });
  for (const event of ['MESSAGE_EDITED', 'MESSAGE_DELETED', 'MESSAGE_SWIPED'])
    on(event, (index) => {
      epoch++;
      clear();
      const s = scope();
      if (s?.c.enabled) {
        if (s.c.away) invalidate(s.c, Number.isInteger(index) ? index : 0);
        else reset(s.c, s.x.chat, '消息变更，撤销旧依据；请手动补充');
        put(s.k, s.c);
      }
      schedule();
    });
  for (const event of ['GENERATION_ENDED', 'GENERATION_STOPPED', 'CHARACTER_MESSAGE_RENDERED'])
    on(event, () => {
      clear();
      schedule();
    });
  for (const event of ['yzm-memory-state-updated', 'yzm-memory-session-ready']) {
    window.addEventListener(event, schedule);
    listeners.push(() => window.removeEventListener(event, schedule));
  }
  window.addEventListener('storage', (e) => {
    if (e.key === shown) {
      epoch++;
      clear();
      mount(false);
    }
  });
  window.addEventListener('pagehide', (e) => {
    if (e.persisted) return;
    live = false;
    epoch++;
    clearTimeout(timer);
    clear();
    root.remove();
    delete window.silentBandDirectorIntercept;
    for (const off of listeners) off();
  });
  mount();
  schedule();
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
else init();
