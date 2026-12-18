import { endpoint } from './core.js';

export const providers = [
  { id: 'custom', name: '自定义（OpenAI 兼容协议）', url: '' },
  { id: 'openai', name: 'OpenAI', url: 'https://api.openai.com/v1' },
  { id: 'deepseek', name: 'DeepSeek', url: 'https://api.deepseek.com/v1' },
  { id: 'openrouter', name: 'OpenRouter', url: 'https://openrouter.ai/api/v1' },
  { id: 'gemini', name: 'Gemini（OpenAI 兼容）', url: 'https://generativelanguage.googleapis.com/v1beta/openai' },
  { id: 'claude', name: 'Claude（需 OpenAI 兼容网关）', url: '' },
  { id: 'moonshot', name: 'Moonshot / Kimi', url: 'https://api.moonshot.cn/v1' },
  { id: 'dashscope', name: '通义千问（兼容模式）', url: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
  { id: 'siliconflow', name: '硅基流动', url: 'https://api.siliconflow.cn/v1' },
];

export function providerById(id) {
  return providers.find((p) => p.id === id) || providers[0];
}

export function maskKey(token) {
  if (typeof token !== 'string' || !token) return '';
  if (token.length <= 6) return '••••••';
  return `${token.slice(0, 2)}••••••${token.slice(-2)}`;
}

function taggedError(message, code, extra = {}) {
  const e = Error(message);
  e.code = code;
  Object.assign(e, extra);
  return e;
}

/**
 * JSON request with AbortController, timeout and explicit error classes:
 * TIMEOUT / NETWORK (CORS etc.) / PERMISSION (401/403) / HTTP / FORMAT.
 */
export async function requestJson(url, { method = 'GET', token, body, timeout = 30, signal } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout * 1000);
  const relay = () => controller.abort();
  try {
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', relay, { once: true });
    }
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let res;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted)
        throw taggedError(signal?.aborted ? '请求已取消' : '请求超时', 'TIMEOUT', { stage: 'timeout' });
      throw taggedError('网络或跨域（CORS）失败，请检查地址与跨域许可', 'NETWORK', { stage: 'network' });
    }
    if (!res.ok) {
      const permission = res.status === 401 || res.status === 403;
      throw taggedError(
        permission ? `权限不足（HTTP ${res.status}）` : `HTTP ${res.status}`,
        permission ? 'PERMISSION' : 'HTTP',
        { status: res.status, stage: 'http' },
      );
    }
    let data;
    try {
      data = await res.json();
    } catch {
      throw taggedError(`返回格式不是有效 JSON（HTTP ${res.status}）`, 'FORMAT', {
        status: res.status,
        stage: 'format',
      });
    }
    if (data && typeof data === 'object')
      Object.defineProperty(data, '__httpStatus', { value: res.status, enumerable: false, configurable: true });
    return data;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener?.('abort', relay);
  }
}

/** GET {base}/models and return a sorted unique id list. */
export async function fetchModels(base, token, { timeout = 20, signal } = {}) {
  const root = endpoint(base);
  const data = await requestJson(`${root}/models`, { token, timeout, signal });
  if (!data || !Array.isArray(data.data))
    throw taggedError('返回格式不符合模型列表（缺少 data 数组）', 'FORMAT', { stage: 'models' });
  return [
    ...new Set(
      data.data
        .map((v) => (typeof v?.id === 'string' ? v.id.trim() : ''))
        .filter(Boolean),
    ),
  ].sort();
}

/** Plain Chat Completions body: never send plugin-private or credential fields upstream. */
export function cleanChatBody(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const body = {
    model: p.model,
    messages: Array.isArray(p.messages) ? p.messages : [],
    temperature: p.temperature,
    max_tokens: p.max_tokens,
    stream: p.stream ?? false,
    n: p.n ?? 1,
  };
  return Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined));
}

export async function requestChat(base, token, payload, timeout = 45, signal) {
  const root = endpoint(base);
  return requestJson(`${root}/chat/completions`, {
    method: 'POST',
    token,
    body: cleanChatBody(payload),
    timeout,
    signal,
  });
}

// ---- Saved API schemes (never contain API keys) ----
export function sanitizeScheme(s) {
  return {
    name: String(s?.name ?? '').trim().slice(0, 40),
    provider: String(s?.provider ?? 'custom').slice(0, 30),
    url: String(s?.url ?? '').trim().slice(0, 500),
    model: String(s?.model ?? '').trim().slice(0, 200),
  };
}

export function normalizeSchemes(value) {
  let list = value;
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list);
    } catch {
      list = [];
    }
  }
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const s = sanitizeScheme(raw);
    if (!s.name || seen.has(s.name)) continue;
    seen.add(s.name);
    out.push(s);
  }
  return out;
}
