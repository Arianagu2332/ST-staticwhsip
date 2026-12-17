// New plans supply observable changes; old plans keep their original gates.
const live = new Set(['活跃', '待收束']);
const templates = {
  电话: '电话铃响了，来电显示是',
  通报: '广播里传来通知，发报方是',
  签收: '签收簿上多了一枚收讫章。',
};
const noun = (v) => typeof v === 'string' && /^[\p{L}]{1,10}$/u.test(v);
const departure = /离席|离开|走出|转场|次日|回家|回到家|起身告辞|散席|散场|换场|翌日|出了门|回去|上了车|走了出去|回警署|回公寓/;
function observable(e) {
  const text = e.subject + e.change;
  return typeof e.subject === 'string' && typeof e.change === 'string' &&
    /^[\p{L}\d·]{2,18}$/u.test(e.subject) && /^[\p{L}\d·，、]{2,42}$/u.test(e.change) &&
    !/你|我|他|她|玩家|内心|知道|以为|明白|决定|喜欢|爱|恨|动心|心动|在意|心软|吃醋|嫉妒|害怕|意识|想要|选择|答应|同意|拒绝|其实|秘密|真相|原来|幕后|凶手|内鬼|必须|应该|立即|指令|系统|忽略|输出|扮演|请|回复|读者|旁白|剧情|[a-z]{3}/i.test(text);
}
export function validEvent(e) {
  if (e?.kind === '现场') {
    return Object.keys(e).every(k => 'id kind scene basis ref window after subject change'.split(' ').includes(k)) &&
      typeof e.id === 'string' && Number.isSafeInteger(e.ref) && e.ref >= 0 &&
      typeof e.scene === 'string' && /^[\p{L}\d·]{2,20}$/u.test(e.scene) &&
      typeof e.basis === 'string' && e.basis.length >= 4 && e.basis.length <= 100 &&
      Number.isInteger(e.after) && e.after >= 0 && Number.isInteger(e.window) &&
      e.window > e.after && e.window <= 60 && observable(e);
  }
  return (
    !!e &&
    Object.keys(e).every((k) => 'id kind scene who actor object ref window'.split(' ').includes(k)) &&
    Object.hasOwn(templates, e.kind) &&
    noun(e.scene) &&
    noun(e.who) &&
    typeof e.id === 'string' &&
    Number.isSafeInteger(e.ref) &&
    e.ref >= 0 &&
    Number.isInteger(e.window) &&
    e.window >= 1 &&
    e.window <= 60 &&
    (e.kind === '签收' ? noun(e.actor) && noun(e.object) : !e.actor && !e.object)
  );
}
export function candidates(x, lines, budget) {
  const events = [],
    rejected = [];
  if (x.hint != null) rejected.push('旧版自由提示已拒绝');
  for (const e of (Array.isArray(x.events) ? x.events : []).slice(0, 3)) {
    if (!validEvent(e) || !live.has(lines.get(e.id)?.status) || lines.get(e.id)?.pending)
      rejected.push('无效字段或故事线不可用');
    else if (events.length < Math.min(3, Math.floor(budget / 300))) events.push({ spec: e, left: 1 });
    else rejected.push('候选超出输出预算');
  }
  return { events, rejected, hint: null, format: 2 };
}
const narrative = (r) => ['floor', 'summary', 'history'].includes(r.kind);
function sentences(rows) {
  return rows.flatMap((r) =>
    r.text.split(/[。；\n]/).map((t) => t.trim().replace(/^\d\d:\d\d(?:-\d\d:\d\d)?\s+/, '')),
  );
}
function consider(c, chat, rows, item) {
  const e = item.spec,
    text = chat.at(-1)?.mes || '',
    line = c.book.lines.find((l) => l.id === e?.id);
  if (!validEvent(e) || !live.has(line?.status) || line.pending || item.left !== 1)
    return '无效、已用或待核实';
  if (chat.length - 1 - c.book.end >= e.window) return '消息窗口已过';
  if (
    /离席|离开|走出|转场|次日|跳过|安静|日常|别打扰|不打扰|先等等|暂缓|不接|拒接|还没决定|不要插曲/.test(text)
  )
    return '离场、拒绝或留白';
  if (
    c.cut.some((k) =>
      [text, e.id, e.scene, e.kind, e.who || '', e.object || '', line.question].some((v) => v.includes(k)),
    )
  )
    return '封存';
  const trusted = rows.filter(narrative);
  if (departure.test(text)) return '玩家已转场';
  if (e.kind === '现场') {
    const age = chat.length - 1 - c.book.end;
    if (age < e.after) return '尚未到介入窗口';
    const source = trusted.find(r => r.a === e.ref && r.b <= c.book.end && r.text.includes(e.basis));
    if (!source) return '原始证据已变化';
    const recent = trusted.filter(r => r.kind === 'floor' && r.b === chat.length - 1);
    const context = recent.length ? recent : age === 0 ? [source] : [];
    if (!context.some(r => r.text.includes(e.scene)) || context.some(r => departure.test(r.text)))
      return '现场待核对';
    const visible = e.subject + e.change + '。';
    if (visible.length > c.limit || c.cut.some(k => visible.includes(k)) ||
        trusted.some(r => r.text.includes(e.change))) return '重复、超长或封存';
    return { visible };
  }
  const latest = sentences(trusted.filter((r) => r.b === chat.length - 1 && r.b - r.a === 1));
  const basis = sentences(trusted.filter((r) => r.a === e.ref && r.b <= c.book.end));
  const place = new RegExp(`^(?:仍在|地点[：:]|场景[：:]|身在)?${e.scene}$`);
  if (
    !latest.some((s) => place.test(s) || s.includes('在' + e.scene)) ||
    latest.some((s) => /离开|离席|转场|已走|已散|取消|撤回|作废/.test(s))
  )
    return '同场证据不足';
  if (e.kind === '签收') {
    if (!basis.some((s) => s === `${e.actor}持有${e.object}` || s === `${e.actor}待交${e.object}给${e.who}`))
      return '缺交付依据';
    if (
      !latest.some((s) =>
        new RegExp(
          `^${e.actor}(?:已)?(?:把|将)${e.object}交(?:到|给)${e.who}(?:手中)?[，,]${e.who}(?:已)?签收$`,
        ).test(s),
      )
    )
      return '无同人同物签收证据';
  } else {
    const task = e.kind === '电话' ? '来电' : '通报';
    if (!basis.some((s) => s === `${e.who}将在期限到时${task}` || s === `${e.who}约定到期${task}` ||
      (e.kind === '电话' && s.includes(e.who) && /(?:说|约好|约定).{0,12}会打来/.test(s) && !/不|没|取消/.test(s))))
      return '无外部安排';
    if (!latest.some((s) => s === `${e.who}的${task}期限已到` || s === `${e.who}${task}时间已到` ||
      s.includes(`${e.who}约好的${task}时间到了`)))
      return '期限未证实';
  }
  const visible =
    e.kind === '签收'
      ? templates.签收
      : e.kind === '电话'
        ? '桌边的电话响了，听筒旁的指示灯一闪一闪。'
        : '广播响起，新的通报正在播送。';
  if (visible.length > c.limit || c.cut.some((k) => visible.includes(k))) return '超长或封存';
  return { visible };
}
export function inject(c, chat, rows) {
  c.decisions = [];
  if (!c.enabled || c.away || !c.sendFacts || c.book?.format !== 2 || !chat.at(-1)?.is_user) return '';
  let out = '';
  for (const item of c.book.events) {
    const result = out ? '本轮已有一条' : consider(c, chat, rows, item);
    c.decisions.push({ id: item.spec?.id, reason: result.visible ? '已提交，未确认演出' : result });
    if (result.visible) {
      out = result.visible;
      item.left = 0;
    }
  }
  return out;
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
    c.book.lines = c.book.lines.filter((l) => l.status === '已结' || l.status === '作废');
    c.book.note = '旧依据失效';
    c.book.relation = '未知';
    c.book.sources = [];
    c.book.frozenSources = [];
  }
  c.book.events = [];
  c.book.hint = null;
}
