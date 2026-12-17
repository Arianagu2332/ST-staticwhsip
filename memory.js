// No calls into Yuzuki's state loader, parser, generators or reconciliation hooks.
export function clean(value) {
  if (typeof value !== 'string' || /[<>]|\{\{|```|javascript:|\b(?:sk-|Bearer\s)[\w-]{6,}/i.test(value))
    return '';
  return value.trim();
}
export function read(ctx, y, blocks = false, snapshots = false) {
  const rows = [],
    state = ctx.chatMetadata?.yuzukiMemory,
    store = y?.Storage;
  let ok = false;
  try {
    ok =
      !!state?.sessionId &&
      (!ctx.chatId || state.sessionId.endsWith(':' + ctx.chatId) || state.sessionId === ctx.chatId) &&
      !store?.isSessionSwitching?.() &&
      store?.getCurrentSessionId?.() === state.sessionId;
  } catch {}
  const tables = ok ? state.records || {} : {};
  const list = (key) =>
    Array.isArray(tables[key]) && !state.tables?.find((t) => t.id === key)?.hidden
      ? tables[key].filter((r) => r && !r.hidden)
      : [];
  function add(range, kind, source, text, scope, speaker) {
    const { start: a, end: b } = range || {};
    if (![a, b].every(Number.isSafeInteger) || a < 0 || b <= a || b > ctx.chat.length || !clean(text)) return;
    if ([scope, range.floorScope].some((s) => s && (s.kind !== 'session' || s.id !== state?.sessionId)))
      return;
    rows.push({
      a,
      b,
      kind,
      source,
      text: clean(text),
      speaker: clean(speaker) || (b === a + 1 ? clean(ctx.chat[a]?.name) : '') || '未知',
    });
  }
  for (const r of list('plot_summary')) {
    for (const [key, field] of [
      ['main', '主线'],
      ['branch', '支线'],
    ]) {
      const lines = String(r.values?.[field] || '')
        .split(/\n+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const meta = r.plotItemMeta?.[key];
      if (meta?.length !== lines.length) continue;
      lines.forEach((text, i) => {
        const m = meta[i];
        if (
          !m ||
          r.hiddenPlotItems?.[key]?.[i] ||
          (m.text && m.text.replace(/\s/g, '') !== text.replace(/\s/g, ''))
        )
          return;
        add(m.sourceRange, 'floor', field, text, m.floorScope);
      });
    }
  }
  const p = state?.settings?.manualPointers;
  for (const r of list('memory_summary')) {
    const parts = r.summarySegments?.length
      ? r.summarySegments
      : [{ ...r.meta?.yzmMemoryTask, summary: r.values?.总结内容 }];
    for (const s of parts) {
      const kind = s.summaryType;
      if (
        !['summary', 'history'].includes(kind) ||
        !(p?.[kind === 'history' ? 'historySummary' : 'summary'] >= s.range?.end)
      )
        continue;
      add(s.range, kind, clean(r.values?.核心角色) || '主线总结', s.summary, s.floorScope || r.floorScope);
    }
  }
  if (blocks)
    ctx.chat.forEach((m, i) => {
      if (m.is_user || m.is_system) return;
      for (const [, block] of String(m.mes).matchAll(/<Memory>([\s\S]*?)<\/Memory>/gi)) {
        for (const [, field, text] of block.matchAll(/^#(主线摘要|支线摘要)[：: \t]*([^#]*)/gm))
          add({ start: i, end: i + 1 }, 'floor', field, text);
      }
    });
  const missing = ['character_profile', 'world_setting'].filter((k) => !Array.isArray(tables[k]));
  if (snapshots && ok) {
    const recent = rows
      .filter((r) => r.b >= ctx.chat.length - 8)
      .map((r) => r.text)
      .join(' ');
    for (const [table, key, fields] of [
      ['character_profile', '角色名', ['当前位置', '待办事项', '人际关系', '约定']],
      ['world_setting', '设定名', ['详细说明']],
    ]) {
      for (const r of list(table).slice(-20)) {
        const who = clean(r.values?.[key]);
        if (!who || !recent.includes(who)) continue;
        for (const field of fields) {
          const text = clean(r.values?.[field]);
          if (!text || text.length > 300) continue;
          rows.push({
            a: null,
            b: null,
            kind: 'snapshot',
            text,
            source: table + ':' + field,
            speaker: who,
            mode:
              { 当前位置: '位置未核实', 待办事项: '计划', 人际关系: '判断', 约定: '约定' }[field] || '设定',
          });
        }
      }
    }
  }
  const excerpt = (id, fields) =>
    list(id)
      .slice(-6)
      .map((r) =>
        fields
          .map((f) => clean(r.values?.[f]))
          .filter(Boolean)
          .join(' · '),
      )
      .filter(Boolean);
  return {
    rows,
    ok,
    missing,
    double: ok && state.storyDirector?.enabled === true,
    profiles: excerpt('character_profile', ['角色名', '身份', '性格']),
    world: excerpt('world_setting', ['设定名', '详细说明']),
  };
}
export function facts(rows) {
  const rank = { snapshot: 0, history: 3, summary: 2, floor: 1 };
  const kept = [],
    seen = new Map();
  for (const r of [...rows].sort((a, b) => rank[b.kind] - rank[a.kind])) {
    if (r.kind !== 'snapshot' && kept.some((x) => rank[x.kind] > rank[r.kind] && x.a <= r.a && x.b >= r.b))
      continue;
    kept.push(r);
    const key = r.text.replace(/[\s。；;]+/g, '');
    const item = seen.get(key) || {
      text: r.text,
      mode:
        r.mode ||
        (/声称|自称|说过|表示/.test(r.text)
          ? '声称'
          : /可能|猜测|疑似/.test(r.text)
            ? '推测'
            : /打算|计划|拟于/.test(r.text)
              ? '计划'
              : '摘要记载'),
      refs: [],
    };
    item.refs.push([r.a, r.b, r.source, r.speaker, r.mode || r.kind]);
    seen.set(key, item);
  }
  const out = [...seen.values()];
  for (const i of out)
    if (
      out.some(
        (j) =>
          j !== i &&
          j.text.replace(/不是|没有|未曾/g, (x) => (x === '不是' ? '是' : '')) ===
            i.text.replace(/不是|没有|未曾/g, (x) => (x === '不是' ? '是' : '')),
      )
    )
      i.mode = '冲突待核对';
  return out;
}
