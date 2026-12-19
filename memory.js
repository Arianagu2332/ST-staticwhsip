// No calls into Yuzuki's state loader, parser, generators or reconciliation hooks.
export function clean(value) {
  if (typeof value !== 'string' || /\b(?:sk-|Bearer\s)[\w-]{6,}/i.test(value)) return '';
  return value
    .replace(/[<>]/g, '')
    .replace(/\{\{/g, '｛｛')
    .replace(/\}\}/g, '｝｝')
    .replace(/\`\`\`/g, '')
    .replace(/javascript:/gi, '')
    .trim();
}

/** Sanitize explicitly authorized long-form documents (card, persona, chat text, worldbook). */
export function docClean(value, max = 4000) {
  if (typeof value !== 'string') return '';
  let text = value.replace(/\r/g, '').trim();
  if (!text) return '';
  if (/\b(?:sk-|Bearer\s)[\w-]{8,}/i.test(text)) return '';
  if (text.length > max) text = text.slice(0, max);
  return text;
}

function cleanDoc(value, max = 3000) {
  const c = clean(value);
  if (c) return c.slice(0, max);
  return '';
}

/** Detect worldbook names exposed by different SillyTavern / TauriTavern hosts. */
export function detectWorldbookNames(ctx, win = typeof window !== 'undefined' ? window : null) {
  const out = [];
  const push = (v) => {
    if (!Array.isArray(v)) return;
    for (const n of v) if (typeof n === 'string' && n.trim() && !out.includes(n.trim())) out.push(n.trim());
  };
  try {
    push(ctx?.world_names);
    push(ctx?.worldInfoSettings?.world_names);
    push(ctx?.worldInfo?.names);
    if (typeof ctx?.getWorldInfoNames === 'function') push(ctx.getWorldInfoNames());
    if (win) push(win.world_names);
    if (win && win.worldInfo && typeof win.worldInfo === 'object' && !Array.isArray(win.worldInfo)) {
      // Some hosts keep a map of loaded books on window.worldInfo.
      const keys = Object.keys(win.worldInfo).filter(
        (k) => win.worldInfo[k] && typeof win.worldInfo[k] === 'object',
      );
      if (keys.length && !keys.includes('entries')) push(keys);
    }
    if (ctx?.worldbooks && typeof ctx.worldbooks === 'object' && !Array.isArray(ctx.worldbooks)) {
      push(Object.keys(ctx.worldbooks));
    }
  } catch {}
  return out;
}

function normEntry(entry, key) {
  const uid = String(entry?.uid ?? key ?? '');
  return {
    uid,
    comment: String(entry?.comment ?? entry?.name ?? entry?.key?.[0] ?? '')
      .trim()
      .slice(0, 80),
    content: String(entry?.content ?? '').trim(),
    disable: !!entry?.disable,
    order: Number.isFinite(entry?.order) ? entry.order : 100,
  };
}

/** Normalize SillyTavern world info shape ({entries:{uid:{...}}} or {entries:[...]}). */
export function normalizeWorldbook(raw, name = '') {
  const src = raw?.entries;
  const entries = [];
  if (Array.isArray(src)) src.forEach((entry, i) => entries.push(normEntry(entry, i)));
  else if (src && typeof src === 'object') {
    for (const [key, entry] of Object.entries(src)) entries.push(normEntry(entry, key));
  }
  return {
    name: String(name || raw?.name || '').trim(),
    entries: entries
      .filter((e) => e.content && !e.disable)
      .sort((a, b) => a.order - b.order || String(a.uid).localeCompare(String(b.uid))),
  };
}

export function read(ctx, y, blocksOrOptions = false, legacySnapshots = false) {
  const opts =
    blocksOrOptions && typeof blocksOrOptions === 'object'
      ? blocksOrOptions
      : { blocks: !!blocksOrOptions, snapshots: !!legacySnapshots };
  const perm = opts.perm && typeof opts.perm === 'object' ? opts.perm : null,
    newMode = !!perm,
    blocks = opts.blocks !== undefined ? !!opts.blocks : !!(perm && perm.blocks),
    snapshots = !!opts.snapshots,
    worldbooks = Array.isArray(opts.worldbooks) ? opts.worldbooks : [];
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
  function add(range, kind, source, text, scope, speaker, extra = {}) {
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
      ...extra,
    });
  }
  for (const r of list('plot_summary')) {
    for (const [key, field, cat] of [
      ['main', '主线', 'main'],
      ['branch', '支线', 'branch'],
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
        add(m.sourceRange, 'floor', cat === 'main' ? '主线摘要' : '支线摘要', text, m.floorScope, undefined, {
          cat,
          cats: ['floor', cat],
          label: cat === 'main' ? '主线摘要' : '支线摘要',
          ...(m.source ? { channel: m.source } : {}),
        });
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
      add(
        s.range,
        kind,
        kind === 'summary' ? '25楼小结' : '100楼大结',
        s.summary,
        s.floorScope || r.floorScope,
        clean(r.values?.核心角色) || '主线总结',
        {
          cat: kind === 'summary' ? 'summary25' : 'summary100',
          cats: [kind === 'summary' ? 'summary25' : 'summary100'],
        },
      );
    }
  }
  if (blocks)
    ctx.chat.forEach((m, i) => {
      if (m.is_user || m.is_system) return;
      for (const [, block] of String(m.mes).matchAll(/<Memory>([\s\S]*?)<\/Memory>/gi)) {
        for (const [, field, text] of block.matchAll(/^#(主线摘要|支线摘要)[：: \t]*([^#]*)/gm))
          add({ start: i, end: i + 1 }, 'floor', field, text, undefined, undefined, {
            cat: 'blocks',
            cats: ['blocks'],
          });
      }
    });
  const missingTables = [
    ['plot_summary', '剧情摘要'],
    ['memory_summary', '记忆总结'],
    ['character_profile', '角色档案'],
    ['world_setting', '世界设定'],
  ];
  const missing = missingTables.filter(([k]) => !Array.isArray(tables[k])).map(([, label]) => label);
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

  // ---- v0.4 分类授权资料（仅在传入 perm 的新模式下生成；available() 继续按开关过滤） ----
  if (newMode) {
    const addDoc = (row) => rows.push(row);
    if (perm.characters !== false) {
      for (const r of list('character_profile').slice(-30)) {
        const who = clean(r.values?.['角色名']);
        if (!who) continue;
        const text = cleanDoc(
          ['身份', '性格', '当前位置', '周围角色', '人际关系', '着装', '待办事项', '约定']
            .map((f) => {
              const v = clean(r.values?.[f]);
              return v ? `${f}：${v}` : '';
            })
            .filter(Boolean)
            .join('；'),
        );
        if (!text) continue;
        addDoc({
          a: null,
          b: null,
          kind: 'profile',
          cat: 'characters',
          cats: ['characters'],
          source: '角色档案',
          speaker: who,
          mode: '角色档案资料',
          text,
        });
      }
    }
    if (perm.world !== false) {
      for (const r of list('world_setting').slice(-30)) {
        const name = clean(r.values?.['设定名']);
        const text = cleanDoc(
          ['类型', '详细说明', '影响范围']
            .map((f) => {
              const v = clean(r.values?.[f]);
              return v ? `${f}：${v}` : '';
            })
            .filter(Boolean)
            .join('；'),
        );
        if (!text) continue;
        addDoc({
          a: null,
          b: null,
          kind: 'world',
          cat: 'world',
          cats: ['world'],
          source: '世界设定',
          speaker: name || '世界设定',
          mode: '世界设定资料',
          text,
        });
      }
    }
    if (perm.card) {
      const char = ctx.characters?.[ctx.characterId] ?? ctx.character;
      const desc = docClean(char?.description ?? char?.data?.description ?? '', 4000);
      if (desc)
        addDoc({
          a: null,
          b: null,
          kind: 'card',
          cat: 'card',
          cats: ['card'],
          source: '当前角色卡描述',
          speaker: char?.name || '角色卡',
          mode: '角色卡描述',
          text: desc,
        });
    }
    if (perm.persona) {
      const desc = docClean(
        ctx.powerUserSettings?.persona_description ||
          ctx.persona_description ||
          ctx.userPersona?.description ||
          '',
        4000,
      );
      if (desc)
        addDoc({
          a: null,
          b: null,
          kind: 'persona',
          cat: 'persona',
          cats: ['persona'],
          source: '玩家 persona',
          speaker: ctx.name1 || '玩家',
          mode: '玩家设定',
          text: desc,
        });
    }
    if (perm.chatText) {
      const start = Math.max(0, ctx.chat.length - 100);
      for (let i = start; i < ctx.chat.length; i++) {
        const m = ctx.chat[i];
        const text = docClean(m?.mes, 4000);
        if (!text) continue;
        addDoc({
          a: i,
          b: i + 1,
          kind: 'chat',
          cat: 'chatText',
          cats: ['chatText'],
          source: '当前聊天正文',
          speaker: clean(m?.name) || (m?.is_user ? clean(ctx.name1) || '玩家' : '角色'),
          mode: m?.is_user ? '玩家原文' : '正文原文',
          text,
        });
      }
    }
    if (perm.worldbook) {
      for (const book of worldbooks) {
        if (!book || typeof book.name !== 'string') continue;
        for (const entry of book.entries || []) {
          const text = docClean(entry.content, 4000);
          if (!text) continue;
          addDoc({
            a: null,
            b: null,
            kind: 'worldbook',
            cat: 'worldbook',
            cats: ['worldbook'],
            source: '世界书·' + book.name,
            speaker: entry.comment || book.name,
            mode: '世界书条目',
            text,
            wb: { book: book.name, uid: String(entry.uid) },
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
  const rank = {
    snapshot: 0,
    worldbook: 6,
    card: 7,
    persona: 7,
    profile: 6,
    world: 6,
    chat: 5,
    history: 4,
    summary: 3,
    floor: 2,
  };
  const kept = [],
    seen = new Map();
  const rankOf = (r) => rank[r.kind] ?? 1;
  for (const r of [...rows].sort((a, b) => rankOf(b) - rankOf(a))) {
    if (
      r.kind !== 'snapshot' &&
      r.a != null &&
      kept.some((x) => rankOf(x) > rankOf(r) && x.a != null && x.a <= r.a && x.b >= r.b)
    )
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
    if (r.mode && item.mode === '摘要记载') item.mode = r.mode;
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
