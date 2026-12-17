import { pause, resume, invalidate } from './events.js';
import {
  reconcileSources,
  initial,
  defaults,
  genres,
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
} from './core.js';
import { clean, read, facts } from './memory.js';
const ctx = () => window.SillyTavern.getContext(),
  id = 'silent-band',
  listeners = [];
let root,
  timer,
  epoch = 0,
  account,
  shown,
  live = true;
const key = (...parts) => `${id}:${account}:${JSON.stringify(parts)}`;
const get = (k, d) => JSON.parse(localStorage.getItem(k) ?? 'null') ?? d;
const put = (k, v) => localStorage.setItem(k, JSON.stringify(v));
const clear = () => ctx().setExtensionPrompt(id, '', 1, 1, false, 0);
function scope() {
  const x = ctx(),
    card =
      x.groupId != null && x.groupId !== '' ? `group:${x.groupId}` : x.characters?.[x.characterId]?.avatar;
  const chat = x.getCurrentChatId?.() || x.chatId;
  if (!card || !chat || !account) return null;
  const k = key('chat', card, chat),
    c = get(k, initial());
  return { x, k, c, card, pk: key('card', card), gk: key('default') };
}
// Only the locally chosen genre may enter the request, not raw local context.
function recommend(s, data) {
  const { c, x } = s;
  if (c.genre || c.reference || c.away) return c;
  const local =
    c.floor || !c.sendSetting
      ? ''
      : [
          clean(x.characters?.[x.characterId]?.description),
          clean(x.powerUserSettings?.persona_description),
          ...data.world,
        ].join(' ');
  const genre = style(
    { ...c, setting: c.sendSetting ? c.setting : '' },
    local + ' ' + (c.sendFacts ? data.rows.at(-1)?.text || '' : ''),
  ).split(' / ')[0];
  return { ...c, genre };
}
const prompts = (s) => get(s.pk, null) || get(s.gk, defaults);
const snapshot = (s) => {
  if (s.c.away) return { rows: [], ok: false };
  const data = read(
    s.x,
    window.YuzukiMemory,
    s.c.enabled && s.c.blocks,
    s.c.snapshots && s.c.sendSetting && !s.c.floor && !s.c.pauses?.length,
  );
  return { ...data, rows: available(s.c, data) };
};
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
function reconcile(s) {
  const { c, x } = s;
  sync(c, x.chat);
  const data = snapshot(s);
  // A temporarily missing session during boot is not evidence of deletion.
  if (!data.ok && !c.blocks && !c.manual) return data;
  const next = reconcileSources(
    c.book,
    data.rows.filter((r) => r.kind !== 'snapshot'),
    stamp,
  );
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
const secrets = new Map();
async function direct(base, token, seconds, body) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), seconds * 1000);
  try {
    const headers = {Authorization: `Bearer ${token}`};
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(base + (body ? '/chat/completions' : '/models'), {
      method: body ? 'POST' : 'GET', headers, credentials:'omit', redirect:'error', referrerPolicy:'no-referrer',
      signal:controller.signal, body:body && JSON.stringify(body),
    });
    if (!res.ok) throw Error(`独立连接 HTTP ${res.status}`);
    return await res.json();
  } catch (err) {
    if (/^独立连接 HTTP \d+$/.test(err.message)) throw err;
    throw Error(controller.signal.aborted ? '超时' : '独立连接失败，请检查地址、跨域许可和返回格式');
  } finally { clearTimeout(timeout); }
}
function send(body, seconds) {
  return new Promise((resolve, reject) => {
    const req = new XMLHttpRequest();
    req.open('POST', '/api/backends/chat-completions/generate');
    for (const [name, value] of Object.entries(ctx().getRequestHeaders())) req.setRequestHeader(name, value);
    req.timeout = seconds * 1000;
    req.responseType = 'json';
    req.onload = () => (req.status === 200 ? resolve(req.response) : reject(Error()));
    req.onerror = req.onabort = () => reject(Error());
    req.ontimeout = () => reject(Error('超时'));
    req.send(JSON.stringify(body));
  });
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
      const target = route(x,c);
      const token = c.link === '独立' ? secrets.get(k)?.get(target.custom_url) : null;
      if (c.link === '独立' && !token) return notice(k,'请先填写独立 API 密钥，未发送');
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
        send: token ? ({custom_url,chat_completion_source,...payload},seconds) => direct(custom_url,token,seconds,payload) : send,
        current,
        save(entry) {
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
          latest.ledger[i] = entry;
          if (entry.status === '已完成' && current())
            latest.book = {
              ...c.book,
              sources: rows
                .filter((r) => r.kind !== 'snapshot')
                .map((r) => ({ a: r.a, b: r.b, id: stamp(r) })),
            };
          if (latest.enabled && !latest.away) latest.message = entry.status;
          put(k, latest);
          status();
        },
      });
    })
    .catch((e) => notice(k, safeError(e)));
}
const safeError = (e) =>
  /^(仅支持|不支持|请指定|请先配置|自定义地址|缺少授权|预算耗尽|超过输入)/.test(e.message)
    ? e.message
    : '无法安全处理，请检查存储、接口或输入';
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
const el = (tag, parent, text) => {
  const n = document.createElement(tag);
  if (text != null) n.textContent = text;
  parent.append(n);
  return n;
};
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
    data.missing?.length ? '档案或世界表缺失，已降级' : '',
    data.double ? '⚠ Yuzuki 内置导演已开，请自行确认双导演。' : '',
    !c.away && !data.ok ? '未匹配 Yuzuki 快照。仅用主动导入或授权区块。' : '',
    !c.away && !data.rows.length ? '没有可用摘要，自动暂停。' : '',
    `目的地：${destination}。独立计费，不继承正文预设。`,
    `已占用 ${c.ledger.length}/${c.total} 次 · 上次正文新增 ${c.actual?.length || 0} 字`,
    c.message,
  ]
    .filter(Boolean)
    .join('\n');
}
function mount() {
  root.replaceChildren();
  const s = scope();
  shown = s?.k;
  el('summary', root, '无声频段　/　长篇导演');
  if (!s) {
    el('p', root, '请先打开聊天。');
    return;
  }
  const { k, c } = s;
  el('p', root).dataset.status = '';
  const section = (t) => {
    const d = el('details', root);
    el('summary', d, t);
    return d;
  };
  const change = (fn, redraw = true) => {
    const now = scope();
    if (now?.k !== k) return mount();
    const a = now.c;
    fn(a, now);
    a.rev = crypto.randomUUID();
    put(k, a);
    clear();
    if (redraw) mount();
    else status();
  };
  const button = (p, t, fn) => {
    const b = el('button', p, t);
    b.type = 'button';
    b.onclick = () => {
      if (scope()?.k !== k) return mount();
      try {
        fn();
      } catch (e) {
        notice(k, safeError(e));
      }
    };
  };
  function field(p, name, label, options) {
    const l = el('label', p, label),
      v = c[name],
      num = typeof v === 'number',
      bool = typeof v === 'boolean';
    const n = el(Array.isArray(options) && !num ? 'select' : options === 'long' ? 'textarea' : 'input', l);
    n.name = name;
    if (n.tagName === 'SELECT') for (const o of options) n.add(new Option(o || '留空推荐', o));
    if (bool) {
      n.type = 'checkbox';
      n.checked = v;
    } else {
      if (num) {
        n.type = 'number';
        [n.min, n.max, n.step] = [options[0], options[1], options[2] || 1];
      }
      n.value = v;
    }
    n.onchange = () => {
      if (
        (num && (!n.value || !n.checkValidity())) ||
        (!num && !bool && n.value && !clean(n.value)) ||
        (name === 'url' && /[?#@]/.test(n.value))
      ) {
        n.value = scope().c[name];
        return notice(k, '输入无效或包含不安全内容');
      }
      change((a) => {
        a[name] = bool ? n.checked : num ? Number(n.value) : n.value;
        if (['mode', 'interval', 'blocks'].includes(name)) a.base = ctx().chat.length;
        if (
          [
            'sendNotes',
            'sendFacts',
            'sendLines',
            'sendSetting',
            'snapshots',
            'blocks',
            'exclude',
            'manual',
            'setting',
          ].includes(name)
        ) {
          delete a.book;
          delete a.last;
          delete a.actual;
        }
        if (['genre', 'reference', 'romance', 'pace', 'frequency', 'limit'].includes(name) && a.book)
          a.book.events = [];
        a.message = '已保存';
      }, false);
      refreshStyle();
    };
    return n;
  }
  button(root, c.enabled ? '关闭导演' : '启用导演', () =>
    change((a) => {
      a.enabled = !a.enabled;
      a.away = false;
      a.base = ctx().chat.length;
      a.history = identity(ctx().chat);
      if (!a.enabled) reset(a, ctx().chat, '导演已关闭');
      else {
        if (a.closed) a.floor = a.base;
        a.message = '从当前继续，不追跑';
      }
      a.closed = true;
    }),
  );
  if (c.enabled) {
    button(root, c.away ? '恢复' : '导演离场', () =>
      change((a) => {
        if (a.away) resume(a, ctx().chat, identity(ctx().chat));
        else pause(a, ctx().chat);
      }),
    );
    if (!c.away)
      for (const t of ['手动', '初始化', '重试'])
        button(root, t === '手动' ? '立即规划' : t, () => {
          if (confirm('将发送已授权资料，单独计费。继续？')) void run(t);
        });
  }
  const styleBox = section('选导演 · 作品方向');
  field(styleBox, 'genre', '类型', ['', ...Object.keys(genres)]);
  field(styleBox, 'reference', '作品参考 / 一句话混搭', 'long');
  for (const [n, t] of [
    ['romance', '感情比重'],
    ['pace', '节奏'],
    ['frequency', '干预倾向'],
  ])
    field(styleBox, n, t);
  const desc = el('p', styleBox);
  function refreshStyle() {
    const a = scope();
    const data = snapshot(a);
    desc.textContent = style(recommend(a, data));
  }
  refreshStyle();
  const network = section('连接 · 调用时机 · 预算');
  el(
    'p',
    network,
    '独立连接使用 OpenAI 兼容接口，浏览器直连。密钥仅在本页有效，刷新后需重填。',
  );
  const link = field(network, 'link', '连接', ['跟随', '独立']);
  const custom = el('div',network);
  custom.hidden = link.value !== '独立';
  link.addEventListener('change',()=>custom.hidden = link.value !== '独立');
  const address = field(custom,'url','接口地址');
  address.placeholder = 'https://example.com/v1';
  const secret = el('input',el('label',custom,'API 密钥'));
  secret.type='password'; secret.autocomplete='new-password';
  const keys = secrets.get(k) || new Map();
  secrets.set(k,keys);
  const models = el('select',custom);
  models.setAttribute('aria-label','可用模型');
  const model = field(custom,'model','模型 ID');
  model.placeholder='可直接输入';
  const hint = el('p',custom);
  let generation=0;
  function resetList(){
    generation++;
    models.replaceChildren(new Option('请选择模型',''));
    models.hidden=true;
    hint.textContent='';
  }
  function selectAddress(){
    resetList(); secret.value=''; secret.placeholder='输入密钥';
    try { if(keys.has(endpoint(address.value))) secret.placeholder='已设置 · 本页有效'; } catch {}
  }
  selectAddress();
  address.addEventListener('change',selectAddress);
  secret.oninput=()=>{
    resetList();
    try {
      const base=endpoint(address.value);
      const keyText=secret.value.trim().replace(/^Bearer\s+/i,'');
      if(keyText) keys.set(base,keyText); else keys.delete(base);
    } catch { hint.textContent='请先填写有效接口地址'; }
  };
  button(custom,'拉取模型',async()=>{
    const seq=++generation;
    try {
      const base=endpoint(address.value), token=keys.get(base);
      if(!token) throw Error('请先填写 API 密钥');
      hint.textContent='正在获取模型…';
      const data=await direct(base, token, 20);
      if(seq!==generation || !custom.isConnected) return;
      const ids=[...new Set((Array.isArray(data?.data)?data.data:[]).map(v=>clean(v?.id)).filter(Boolean))].sort();
      models.replaceChildren(new Option('请选择模型',''),...ids.map(v=>new Option(v,v)));
      models.hidden=!ids.length;
      if(ids.includes(model.value)) models.value=model.value;
      hint.textContent=ids.length ? `已加载 ${ids.length} 个模型` : '未返回模型列表，可手填 ID';
    } catch(err) { if(seq===generation) hint.textContent=err.message; }
  });
  button(custom,'清除本聊天密钥',()=>{ keys.clear(); selectAddress(); });
  models.onchange=()=>{ if(models.value){ model.value=models.value; model.onchange(); } };
  field(network, 'mode', '触发', ['手动', '联动', '间隔']);
  for (const [n, t, ...bounds] of [
    ['temp', '温度', 0, 2, 0.1],
    ['interval', '每 N 个有效回复', 1, 9999],
    ['gap', '最少间隔（有效回复）', 0, 9999],
    ['per100', '每百回复自动上限', 0, 100],
    ['total', '本聊天总上限', 0, 99999],
    ['input', '输入预算（UTF-8 字节 + 128）', 1, 200000],
    ['output', '输出 token 上限', 1, 16000],
    ['limit', '正文提示字数', 0, 120],
    ['timeout', '超时秒数', 1, 300],
    ['recent', '补带最近消息摘要范围', 0, 50],
  ])
    field(network, n, t, bounds);
  const privacy = section('授权资料 · 手动补充');
  el(
    'p',
    privacy,
    '选中项可发给导演。更改资料授权会清除旧手记和提示。已读取 Yuzuki 时通常无需开启消息区块。',
  );
  for (const [n, t] of [
    ['sendFacts', '摘要及手动补充'],
    ['sendSetting', '精简设定'],
    ['snapshots', '附带相关角色与设定快照（离场后排除）'],
    ['sendNotes', '手记与关系观察'],
    ['sendLines', '未结线'],
    ['blocks', '允许从消息提取摘要区块'],
  ])
    field(privacy, n, t);
  field(privacy, 'setting', '精简角色 / 玩家 / 世界设定', 'long');
  field(privacy, 'manual', '手动摘要或纠正（注明来源）', 'long');
  field(privacy, 'exclude', '剔除含以下文字的记录，每行一项', 'long');
  el(
    'p',
    privacy,
    '推荐可在本地参考卡、人设和世界，默认不会自动发送整张卡。检查室可查看摘选。填写精简设定才会随请求发送。',
  );
  const cuts = section('剪辑 · 封存与重开');
  const word = el('input', cuts);
  word.placeholder = '过程关键词，例如 对口供';
  button(cuts, '封存', () =>
    change((a) => {
      if (clean(word.value)) {
        a.cut = [...new Set([...a.cut, clean(word.value)])];
        if (a.book) a.book.events = [];
      }
    }),
  );
  for (const w of c.cut)
    button(cuts, `重开 · ${w}`, () => change((a) => (a.cut = a.cut.filter((v) => v !== w))));
  const edit = section('导演提示词 · 六段合并');
  const inputs = {};
  const values = prompts(s);
  for (const name of Object.keys(defaults)) {
    inputs[name] = el('textarea', el('label', edit, name));
    inputs[name].value = values[name];
  }
  function extract(v) {
    return Object.fromEntries(
      Object.keys(defaults).map((n) => {
        if (typeof v[n] !== 'string' || (v[n] && !clean(v[n]))) throw Error();
        return [n, v[n]];
      }),
    );
  }
  const draft = () => extract(Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, v.value])));
  for (const [t, path] of [
    ['保存全局', s.gk],
    ['覆盖本卡', s.pk],
  ])
    button(edit, t, () =>
      change((a) => {
        put(path, draft());
        if (a.book) a.book.events = [];
      }),
    );
  button(edit, '取消本卡覆盖', () => change(() => localStorage.removeItem(s.pk)));
  button(edit, '本卡恢复默认', () => change(() => put(s.pk, defaults)));
  button(edit, '全局恢复默认', () => change(() => put(s.gk, defaults)));
  const io = el('textarea', edit);
  io.placeholder = '仅含提示词的 JSON，导入后请再保存';
  button(edit, '导出', () => (io.value = JSON.stringify(draft(), null, 2)));
  button(edit, '导入', () => {
    const v = extract(JSON.parse(io.value));
    for (const n in inputs) inputs[n].value = v[n];
  });
  const usage = section('用量 · 请求账本');
  const bill = el('pre', usage);
  usage.ontoggle = () => {
    if (!usage.open) return;
    const a = scope().c;
    bill.textContent = JSON.stringify(
      a.ledger.map((e) => ({
        ...e,
        usage: e.usage || '未知',
      })),
      null,
      2,
    );
  };
  const audit = section('检查室 · 含剧透和敏感摘要');
  el(
    'p',
    audit,
    '不显示凭据，遮盖常见邮箱和手机号。摘要、人名及你的手记可能敏感，请勿直接分享。下次输入是当前快照，后台调用时会重新核对。',
  );
  const output = el('pre', audit);
  function inspect() {
    if (!audit.open) {
      output.textContent = '';
      return;
    }
    const now = scope(),
      a = now.c,
      data = snapshot(now);
    let preview;
    try {
      preview = build(recommend(now, data), data.rows, prompts(now), route(now.x, a)).messages;
    } catch (e) {
      preview = safeError(e);
    }
    output.textContent = JSON.stringify(
      {
        下次输入: preview,
        上次输入: a.last,
        上次提交正文提示: a.actual || '无',
        手记: a.book,
        介入判断: a.decisions,
        暂停区间: a.pauses,
        来源: facts(data.rows),
        仅本地摘选:
          a.floor || a.away
            ? undefined
            : {
                角色: clean(now.x.characters?.[now.x.characterId]?.description).slice(0, 500),
                玩家: clean(now.x.powerUserSettings?.persona_description).slice(0, 300),
                档案: data.profiles,
                世界: data.world,
              },
      },
      (_, value) =>
        typeof value === 'string'
          ? value.replace(/[\w.+-]+@[\w.-]+\.\w+/g, '[邮箱]').replace(/\b1[3-9]\d{9}\b/g, '[号码]')
          : value,
      2,
    );
  }
  audit.ontoggle = inspect;
  button(audit, '刷新预览', inspect);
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
  root = el('details', container);
  root.id = id;
  root.ontoggle = () => {
    if (root.open) mount();
  };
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
    mount();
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
      mount();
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
