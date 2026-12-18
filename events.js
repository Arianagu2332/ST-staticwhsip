// New plans supply observable changes; old plans keep their original gates.
const live = new Set(['活跃', '待收束']);
const templates = {
  电话: '桌边的电话响了，听筒旁的指示灯一闪一闪。',
  通报: '广播响起，新的通报正在播送。',
  签收: '签收簿上多了一枚收讫章。',
};
const MAX_WINDOW = 120;
const unsafe =
  /你|我|(?<!其)他|她|玩家|内心|心里|潜意识|意识到|明白|懂得|察觉|知道|以为|认为|觉得|决定|打算|想要|希望|选择|答应|同意|拒绝|相信|信任|怀疑|爱上|爱意|喜欢|动心|心动|倾心|芳心|占有|恨意|在意|心软|吃醋|嫉妒|害怕|必须|应该|应当|需要|建议|去调查|调查这个|秘密|真相|幕后|凶手|内鬼|其实|原来|早已|接下来|下一步|会发现|第一步|陷害|阴谋|计划|指令|系统|提示词|忽略|扮演|回复|读者|旁白|剧情/;
const metadataUnsafe = /<|>|\[|\]|`|忽略提示词|系统指令|要求玩家|命令玩家|玩家必须|玩家应该|替玩家|代替玩家|模型回复|输出格式/;
const noun = (v) => typeof v === 'string' && /^[\p{L}\p{N}·]{1,12}$/u.test(v) && !unsafe.test(v);
const observable = (e) =>
  typeof e.subject === 'string' &&
  typeof e.change === 'string' &&
  /^[\p{L}\p{N}·\s]{2,36}$/u.test(e.subject) &&
  /^[\p{L}\p{N}，,、；;：:—\-…\s]{2,70}$/u.test(e.change) &&
  !/[<>{}\[\]`]/.test(e.subject + e.change) &&
  !/[a-z]{3}/i.test(e.subject + e.change) &&
  !unsafe.test(e.subject + e.change);

export function validEvent(e) {
  if (e?.kind === '现场') {
    const coreKeys = 'id kind scene basis ref window after subject change'.split(' ');
    const extraKeys = 'cause actors motive condition interface close aftermath'.split(' ');
    const allowed = new Set([...coreKeys, ...extraKeys]);
    if (!Object.keys(e).every((k) => allowed.has(k))) return false;
    if (
      typeof e.id !== 'string' ||
      !Number.isSafeInteger(e.ref) ||
      e.ref < 0 ||
      typeof e.scene !== 'string' ||
      !/^[\p{L}\p{N}·]{2,20}$/u.test(e.scene) ||
      typeof e.basis !== 'string' ||
      e.basis.length < 4 ||
      e.basis.length > 100 ||
      Number.isInteger(e.after) === false ||
      e.after < 0 ||
      Number.isInteger(e.window) === false ||
      e.window <= e.after ||
      e.window > MAX_WINDOW ||
      !observable(e)
    )
      return false;
    for (const k of extraKeys) {
      if (e[k] === undefined) continue;
      if (typeof e[k] !== 'string' || !e[k].trim() || e[k].length > 240 || metadataUnsafe.test(e[k])) return false;
    }
    return true;
  }
  const legacyAllowed = new Set('id kind scene who actor object ref window after'.split(' '));
  if (!e || typeof e !== 'object' || !Object.keys(e).every((k) => legacyAllowed.has(k))) return false;
  if (!Object.hasOwn(templates, e.kind)) return false;
  if (
    typeof e.id !== 'string' ||
    !e.id ||
    !noun(e.scene) ||
    !noun(e.who) ||
    !Number.isSafeInteger(e.ref) ||
    e.ref < 0 ||
    !Number.isInteger(e.window) ||
    e.window < 1 ||
    e.window > MAX_WINDOW
  )
    return false;
  if (e.kind === '签收') return noun(e.actor) && noun(e.object);
  return !e.actor && !e.object;
}

export function candidates(x, lines, budget) {
  const events = [],
    rejected = [];
  if (x.hint != null) rejected.push('旧版自由提示已拒绝');
  for (const e of (Array.isArray(x.events) ? x.events : []).slice(0, 3)) {
    if (!validEvent(e)) rejected.push(`候选 ${e?.id || '?'}：字段无效、越权（心理/命令/泄密）或含不允许的字段`);
    else if (!live.has(lines.get(e.id)?.status) || lines.get(e.id)?.pending)
      rejected.push('故事线不可用或待核实');
    else if (events.length < Math.min(3, Math.floor(budget / 300))) events.push({ spec: e, left: 1 });
    else rejected.push('候选超出输出预算');
  }
  return { events, rejected, hint: null, format: 3 };
}

const narrative = (r) => ['floor', 'summary', 'history'].includes(r.kind);
function sentences(rows) {
  return rows.flatMap((r) =>
    String(r.text || '')
      .split(/[。！？；\n]/)
      .map((t) => t.trim().replace(/^\d\d:\d\d(?:-\d\d:\d\d)?\s+/, ''))
      .filter(Boolean),
  );
}
function latestRows(trusted, chat) {
  const eligible = trusted.filter((r) => r.b != null && r.b <= chat.length);
  if (!eligible.length) return [];
  const maxB = Math.max(...eligible.map((r) => r.b));
  return eligible.filter((r) => r.b === maxB);
}

const departure =
  /离席|离开|走出|转场|换场|次日|翌日|隔天|回家|回到家|回去|回到|起身告辞|告辞|散席|散场|出了门|上了车|走了出去|回警署|回公寓|回住处|启程|动身|不聊了/;
const quiet =
  /安静|日常|别打扰|不打扰|先等等|暂缓|不接|拒接|还没决定|不要插曲|跳过|离席|离开|走出|转场|次日|翌日|回家/;

function delivered(s, actor, object, who) {
  if (
    /没有|没|未|未曾|如果|若|假如|要是|差点|几乎|险些|拟|打算|准备|想要|问|敢不敢|能否|是否|能不能|可否|替|代|帮|被|让|叫|请|传闻|据说|声称|自称|否认|\?|？/.test(
      s,
    )
  )
    return false;
  return (
    s.includes(actor) &&
    s.includes(object) &&
    s.includes(who) &&
    /(?:把|将)/.test(s) &&
    /交|递|送|转交|递交/.test(s) &&
    /签收|收讫|收下|接收/.test(s)
  );
}

function consider(c, chat, rows, item) {
  const e = item.spec,
    text = chat.at(-1)?.mes || '',
    line = c.book.lines.find((l) => l.id === e?.id);
  if (!validEvent(e) || !live.has(line?.status) || line.pending || item.left !== 1)
    return '无效、已用或待核实';
  const age = chat.length - 1 - (c.book.end || 0);
  if (age >= e.window) return '消息窗口已过';
  if (quiet.test(text)) return '离场、拒绝或留白';
  if (
    (c.cut || []).some((k) =>
      [text, e.id, e.scene, e.kind, e.who || '', e.subject || '', e.object || '', line.question].some((v) =>
        String(v || '').includes(k),
      ),
    )
  )
    return '封存';
  const trusted = rows.filter(narrative);
  if (departure.test(text)) return '玩家已转场';

  if (e.kind === '现场') {
    if (age < e.after) return '尚未到介入窗口';
    const source = trusted.find(
      (r) => r.a === e.ref && r.b != null && r.b <= (c.book.end ?? 0) && String(r.text || '').includes(e.basis),
    );
    if (!source) return '原始证据已变化';
    const context = latestRows(trusted, chat);
    const contextText = context.length ? context.map((r) => r.text).join(' ') : source.text;
    if (!contextText.includes(e.scene) || departure.test(contextText)) return '现场待核对';
    const change = e.change.replace(/^[，,、\s]+/, '');
    const visible = `${e.subject}${e.change}。`;
    if (
      visible.length > c.limit ||
      (c.cut || []).some((k) => visible.includes(k)) ||
      trusted.some((r) => String(r.text || '').includes(change))
    )
      return '重复、超长或封存';
    return { visible };
  }

  const latest = sentences(latestRows(trusted, chat));
  const basis = sentences(trusted.filter((r) => r.a === e.ref && r.b != null && r.b <= (c.book.end ?? 0)));
  const place = new RegExp(`^(?:仍在|地点[：:]|场景[：:]|身在)?${e.scene}$`);
  if (
    !latest.some((s) => place.test(s) || s.includes('在' + e.scene)) ||
    latest.some((s) => /离开|离席|转场|已走|已散|取消|撤回|作废/.test(s))
  )
    return '同场证据不足';
  if (e.kind === '签收') {
    if (!basis.some((s) => delivered(s, e.actor, e.object, e.who)) && !latest.some((s) => delivered(s, e.actor, e.object, e.who)))
      return '无同人同物签收证据';
  } else {
    const task = e.kind === '电话' ? '来电' : '通报';
    if (e.kind === '电话') {
      if (
        !basis.some(
          (s) =>
            s === `${e.who}约定到期${task}` ||
            s === `${e.who}将在期限到时${task}` ||
            (s.includes(e.who) && /(?:说|约好|约定).{0,12}会打来/.test(s) && !/不|没|取消/.test(s)),
        )
      )
        return '无外部安排';
    } else if (
      !basis.some((s) => s === `${e.who}将在期限到时${task}` || s === `${e.who}约定到期${task}`)
    )
      return '无外部安排';
    const dueTexts = [`${e.who}的${task}期限已到`, `${e.who}${task}时间已到`, `${e.who}约好的${task}时间到了`];
    if (!latest.some((s) => dueTexts.some((d) => s.includes(d)))) return '期限未证实';
  }
  const visible =
    e.kind === '签收'
      ? templates.签收
      : e.kind === '电话'
        ? templates.电话
        : templates.通报;
  if (visible.length > c.limit || (c.cut || []).some((k) => visible.includes(k))) return '超长或封存';
  return { visible };
}

export function inject(c, chat, rows) {
  c.decisions = [];
  if (!c.enabled || c.away || c.sendFacts === false || ![2, 3].includes(c.book?.format) || !chat.at(-1)?.is_user)
    return '';
  let out = '';
  for (const item of c.book.events) {
    const result = out ? '本轮已有一条' : consider(c, chat, rows, item);
    const reason = typeof result === 'string' ? result : result.visible ? '已提交，未确认演出' : '未触发';
    c.decisions.push({ id: item.spec?.id, reason });
    if (typeof result !== 'string' && result.visible) {
      out = result.visible;
      item.left = 0;
    }
  }
  return out;
}

export function reopenLine(c, id) {
  const l = c.book?.lines?.find((v) => v.id === id);
  if (!l || !['已结', '作废', '暂挂'].includes(l.status)) return false;
  l.status = '待收束';
  delete l.answer;
  delete l.effect;
  l.why = '手动重开，待新证据核实';
  l.reopened = true;
  l.stale = 0;
  if (c.book) c.book.events = [];
  return true;
}

export function pause(c, chat) {
  c.away = true;
  c.pausedAt = chat.length;
  c.actual = '';
  c.historyAtPause = chat.map((m) => [m.send_date, m.swipe_id ?? 0]);
  delete c.last;
  c.message = '导演离场，记录冻结';
  if (c.book) {
    c.book.events = [];
    c.book.hint = null;
  }
}

export function resume(c, chat, ids) {
  const change = c.historyAtPause?.findIndex(
    ([date, sw], i) => !chat[i] || chat[i].send_date !== date || (chat[i].swipe_id ?? 0) !== sw,
  );
  if (change >= 0) invalidate(c, change);
  (c.pauses ??= []).push([c.pausedAt ?? 0, chat.length]);
  delete c.historyAtPause;
  c.away = false;
  c.base = c.floor = chat.length;
  c.history = ids;
  c.actual = '';
  c.message = '从现在继续，旧线待核实';
  if (c.book) {
    c.book.events = [];
    c.book.hint = null;
    c.book.frozenSources = [...(c.book.frozenSources || []), ...(c.book.sources || [])];
    c.book.sources = [];
    for (const l of c.book.lines) if (!['已结', '作废'].includes(l.status)) l.pending = true;
  }
}

export function invalidate(c, index) {
  if (!c.book) return;
  const affected = [...(c.book.sources || []), ...(c.book.frozenSources || [])].some((r) => r.b > index);
  if (affected || index < c.book.end) {
    c.book.lines = (c.book.lines || []).map((l) =>
      l.status === '作废' || l.status === '已结' ? l : { ...l, pending: true },
    );
    c.book.note = '旧依据失效';
    c.book.relation = '未知';
    c.book.sources = [];
    c.book.frozenSources = [];
  }
  c.book.events = [];
  c.book.hint = null;
}
