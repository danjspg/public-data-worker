import { redactString } from './redact.mjs';

export class LlmError extends Error {
  constructor(message, { status = null, retryable = false } = {}) {
    super(redactString(message).slice(0, 500));
    this.name = 'LlmError';
    this.status = status;
    this.retryable = retryable;
  }
}

export function deepSeekConfigFromEnv(env = process.env, policies = null) {
  const llm = policies?.llm || {};
  const apiKey = String(env.DEEPSEEK_API_KEY || '').trim();
  const provider = String(env.AGENT_LLM_PROVIDER || llm.provider || 'deepseek').toLowerCase();
  const allowOpenAiFallback = llm.allowOpenAiFallback === true && /^(1|true)$/i.test(String(env.AGENT_ALLOW_OPENAI_FALLBACK || ''));
  const baseUrl = String(env.DEEPSEEK_BASE_URL || llm.baseUrl || 'https://api.deepseek.com').replace(/\/+$/, '');
  return {
    provider,
    apiKey,
    baseUrl,
    model: String(env.DEEPSEEK_MODEL || llm.defaultModel || 'deepseek-chat'),
    reasoningModel: String(env.DEEPSEEK_REASONING_MODEL || llm.reasoningModel || 'deepseek-reasoner'),
    timeoutMs: Number(env.AGENT_LLM_TIMEOUT_MS || llm.timeoutMs || 45000),
    allowOpenAiFallback,
    openAiFallbackKey: allowOpenAiFallback ? String(env.OPENAI_API_KEY || '').trim() : '',
  };
}

export function credentialStatus(env = process.env, policies = null) {
  const cfg = deepSeekConfigFromEnv(env, policies);
  if (cfg.apiKey) {
    return { available: true, provider: cfg.provider, model: cfg.model, reason: null, baseUrlConfigured: true };
  }
  if (cfg.allowOpenAiFallback && cfg.openAiFallbackKey) {
    return { available: true, provider: 'openai-fallback', model: String(env.AGENT_OPENAI_MODEL || 'gpt-4.1-mini'), reason: 'deepseek_missing_openai_explicit_fallback', baseUrlConfigured: true };
  }
  return {
    available: false,
    provider: cfg.provider,
    model: cfg.model,
    reason: 'deepseek_credential_missing',
    detail: 'DEEPSEEK_API_KEY is not configured for unattended execution. Interactive/OpenCode subscription access is not an API credential for GitHub Actions.',
    baseUrlConfigured: false,
  };
}

export function createDeepSeekClient({ env = process.env, policies = null, fetchImpl = globalThis.fetch, now = () => new Date() } = {}) {
  const cfg = deepSeekConfigFromEnv(env, policies);
  const status = credentialStatus(env, policies);

  async function chat({ messages, model, maxTokens, temperature = 0.2, responseFormat = 'json_object', timeoutMs } = {}) {
    if (!status.available) throw new LlmError('DeepSeek credential is not configured', { status: 401 });
    const useFallback = status.provider === 'openai-fallback';
    const apiKey = useFallback ? cfg.openAiFallbackKey : cfg.apiKey;
    const url = useFallback
      ? `${String(env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '')}/chat/completions`
      : `${cfg.baseUrl}/chat/completions`;
    const body = {
      model: model || (useFallback ? 'gpt-4.1-mini' : cfg.model),
      messages,
      temperature,
      max_tokens: Math.max(16, Math.min(Number(maxTokens || 900), 4096)),
      stream: false,
    };
    if (responseFormat === 'json_object') body.response_format = { type: 'json_object' };
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': 'OpenList-Agent-Runtime/1.0',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Number(timeoutMs || cfg.timeoutMs || 45000)),
    });
    const text = await response.text();
    if (!response.ok) {
      const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
      throw new LlmError(`DeepSeek API HTTP ${response.status}: ${text.slice(0, 300)}`, { status: response.status, retryable });
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new LlmError('DeepSeek API returned non-JSON response', { status: response.status });
    }
    const content = parsed?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new LlmError('DeepSeek API returned an empty completion', { status: response.status });
    }
    const usage = parsed.usage || {};
    return {
      ok: true,
      content,
      model: parsed.model || body.model,
      finishReason: parsed?.choices?.[0]?.finish_reason || null,
      usage: {
        promptTokens: Number(usage.prompt_tokens || 0),
        completionTokens: Number(usage.completion_tokens || 0),
        totalTokens: Number(usage.total_tokens || 0),
      },
      receivedAt: now().toISOString(),
    };
  }

  return { status, config: cfg, chat, available: () => status.available };
}

export function estimateCostUsd(usage, pricing = { input: 0.27, output: 1.1 }) {
  const input = Number(usage?.promptTokens || 0);
  const output = Number(usage?.completionTokens || 0);
  const usd = (input * Number(pricing.input || 0) + output * Number(pricing.output || 0)) / 1_000_000;
  return Math.round(usd * 1_000_000) / 1_000_000;
}

export async function verifyDeepSeekCredential({ env = process.env, policies = null, fetchImpl = globalThis.fetch, live = false } = {}) {
  const status = credentialStatus(env, policies);
  if (!status.available) return { ...status, verified: false };
  if (!live) return { ...status, verified: false, note: 'presence check only; pass --live for a bounded API call' };
  const client = createDeepSeekClient({ env, policies, fetchImpl });
  try {
    const result = await client.chat({
      messages: [
        { role: 'system', content: 'Reply with JSON only: {"ok":true}. No other text.' },
        { role: 'user', content: 'credential verification' },
      ],
      maxTokens: 16,
      responseFormat: 'json_object',
      timeoutMs: 20000,
    });
    return { ...status, verified: true, liveModel: result.model, usage: result.usage };
  } catch (error) {
    return { ...status, verified: false, error: redactString(error.message), statusCode: error.status ?? null };
  }
}
