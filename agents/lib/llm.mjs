import { redactString } from './redact.mjs';
import { runOpenCodeInference } from './opencode-cli.mjs';

export class LlmError extends Error {
  constructor(message, { status = null, retryable = false } = {}) {
    super(redactString(message).slice(0, 500));
    this.name = 'LlmError';
    this.status = status;
    this.retryable = retryable;
  }
}

function policiesInference(policies) {
  const llm = policies?.llm || {};
  const inference = policies?.inference || {};
  return {
    preferredProvider: String(inference.preferredProvider || llm.provider || 'opencode').toLowerCase(),
    opencode: {
      model: llm.opencode?.model || llm.defaultModel || 'opencode-go/deepseek-v4.1-flash',
      reasoningModel: llm.opencode?.reasoningModel || llm.reasoningModel || 'opencode-go/deepseek-v4-pro',
      agent: llm.opencode?.agent || 'openlist-json',
      timeoutMs: Number(llm.opencode?.timeoutMs || llm.timeoutMs || 60000),
    },
    allowance: inference.allowance || {
      usageUrl: 'https://opencode.ai/inference/go/v1/usage',
      softLimitPercent: 70,
      hardLimitPercent: 90,
      discretionaryAgents: ['performance-cost', 'quality-security', 'product-growth'],
      priorityAgents: ['incident-response', 'production-reliability', 'data-workflow-operations', 'coordinator'],
    },
    deepseekBaseUrl: String(llm.baseUrl || 'https://api.deepseek.com').replace(/\/+$/, ''),
    deepseekModel: String(llm.defaultModel && !String(llm.defaultModel).startsWith('opencode-go/') ? llm.defaultModel : 'deepseek-chat'),
  };
}

export function inferenceConfigFromEnv(env = process.env, policies = null) {
  const base = policiesInference(policies);
  const configured = String(env.AGENT_LLM_PROVIDER || env.LLM_PROVIDER || '').toLowerCase();
  const provider = configured || base.preferredProvider;
  const opencodeKey = String(env.OPENCODE_API_KEY || env.OPENCODE_GO_API_KEY || '').trim();
  const deepseekKey = String(env.DEEPSEEK_API_KEY || '').trim();
  const genericKey = String(env.AGENT_LLM_API_KEY || '').trim();
  const modelOverride = String(env.AGENT_MODEL || env.LLM_MODEL || '').trim();
  if (provider === 'opencode') {
    return {
      provider: 'opencode',
      billingMode: 'subscription_allowance',
      apiKey: opencodeKey,
      credentialSource: 'OPENCODE_API_KEY',
      model: modelOverride || String(env.OPENCODE_MODEL || base.opencode.model),
      reasoningModel: String(env.OPENCODE_REASONING_MODEL || base.opencode.reasoningModel),
      agent: base.opencode.agent,
      timeoutMs: Number(env.AGENT_LLM_TIMEOUT_MS || base.opencode.timeoutMs),
      allowanceUrl: String(env.OPENCODE_USAGE_URL || base.allowance.usageUrl),
      allowance: base.allowance,
    };
  }
  if (provider === 'deepseek') {
    return {
      provider: 'deepseek',
      billingMode: 'metered_api',
      apiKey: deepseekKey,
      credentialSource: 'DEEPSEEK_API_KEY',
      model: modelOverride || String(env.DEEPSEEK_MODEL || base.deepseekModel),
      reasoningModel: String(env.DEEPSEEK_REASONING_MODEL || 'deepseek-reasoner'),
      baseUrl: String(env.DEEPSEEK_BASE_URL || base.deepseekBaseUrl).replace(/\/+$/, ''),
      timeoutMs: Number(env.AGENT_LLM_TIMEOUT_MS || 45000),
      allowance: base.allowance,
    };
  }
  if (provider === 'openai-compatible' || provider === 'local' || provider === 'ollama') {
    return {
      provider: 'openai-compatible',
      billingMode: 'self_hosted_or_configured_endpoint',
      apiKey: genericKey,
      credentialSource: 'AGENT_LLM_API_KEY',
      baseUrl: String(env.AGENT_LLM_BASE_URL || env.OPENAI_BASE_URL || '').replace(/\/+$/, ''),
      model: modelOverride || String(env.AGENT_MODEL || ''),
      timeoutMs: Number(env.AGENT_LLM_TIMEOUT_MS || 45000),
      allowance: base.allowance,
    };
  }
  return { provider, billingMode: 'unknown', apiKey: '', credentialSource: null, model: modelOverride, allowance: base.allowance };
}

// Backward-compatible name for existing callers/tests.
export const deepSeekConfigFromEnv = inferenceConfigFromEnv;

export function credentialExpiryStatus({ env = process.env, policies = null, now = new Date() } = {}) {
  const credentialPolicy = policies?.inference?.credential || {};
  const keyEnv = credentialPolicy.keyEnv || 'OPENCODE_API_KEY';
  const raw = String(env[credentialPolicy.expiryEnv || 'OPENCODE_CREDENTIAL_EXPIRES_AT'] || '').trim();
  const warningDays = Number(credentialPolicy.warningDays || 30);
  const criticalDays = Number(credentialPolicy.criticalDays || 7);
  const recommendedKind = credentialPolicy.recommendedKind || 'OpenCode Console personal/service API key (oc_sk_...)';
  if (!raw) {
    return {
      available: false,
      declared: false,
      status: 'unknown',
      reason: 'credential_expiry_not_declared',
      keyEnv,
      recommendedKind,
      warningDays,
      criticalDays,
      detail: 'No credential expiry metadata configured. Set repository variable OPENCODE_CREDENTIAL_EXPIRES_AT for expiry warnings; set to "never" for a non-expiring Console service key.',
    };
  }
  if (/^(never|none|non-expiring)$/i.test(raw)) {
    return { available: true, declared: true, status: 'green', neverExpires: true, expiresAt: null, daysRemaining: null, keyEnv, recommendedKind, warningDays, criticalDays };
  }
  const expiresMs = Date.parse(raw);
  if (!Number.isFinite(expiresMs)) {
    return { available: false, declared: true, status: 'unknown', reason: 'credential_expiry_invalid', expiresAt: raw, keyEnv, recommendedKind, warningDays, criticalDays };
  }
  const daysRemaining = Math.floor((expiresMs - now.getTime()) / 86400000);
  const expired = expiresMs <= now.getTime();
  const status = expired || daysRemaining <= criticalDays ? 'red' : daysRemaining <= warningDays ? 'amber' : 'green';
  return {
    available: true,
    declared: true,
    status,
    expiresAt: new Date(expiresMs).toISOString(),
    daysRemaining,
    expired,
    keyEnv,
    recommendedKind,
    warningDays,
    criticalDays,
    reason: status === 'green' ? null : expired ? 'credential_expired' : status === 'red' ? 'credential_expiry_critical' : 'credential_expiry_warning',
    detail: status === 'green'
      ? 'Credential expiry is outside the warning window.'
      : `Credential expires in ${daysRemaining} day(s) (${new Date(expiresMs).toISOString()}); rotate to a durable ${recommendedKind} before expiry.`,
  };
}

export function credentialStatus(env = process.env, policies = null, now = new Date()) {
  const cfg = inferenceConfigFromEnv(env, policies);
  if (cfg.provider === 'opencode') {
    if (!cfg.apiKey) {
      return {
        available: false,
        provider: 'opencode',
        billingMode: cfg.billingMode,
        model: cfg.model,
        credentialSource: cfg.credentialSource,
        reason: 'opencode_credential_missing',
        detail: 'OPENCODE_API_KEY is not configured for unattended execution. Configure an OpenCode Go personal/service API key (or verified existing subscription API credential) as a repository secret; interactive app login alone does not authenticate GitHub Actions.',
        baseUrlConfigured: false,
        credentialExpiry: credentialExpiryStatus({ env, policies, now }),
      };
    }
    const expiry = credentialExpiryStatus({ env, policies, now });
    return {
      available: true,
      provider: 'opencode',
      billingMode: cfg.billingMode,
      model: cfg.model,
      credentialSource: cfg.credentialSource,
      reason: null,
      detail: 'OpenCode CLI runs non-interactively with --standalone and a restricted agent; engineering mode is separately isolated with no secrets and no shell.',
      cliRequired: true,
      credentialExpiry: expiry,
      expiresAt: expiry.expiresAt || null,
      daysRemaining: expiry.daysRemaining ?? null,
      expiryStatus: expiry.status,
    };
  }
  if (cfg.provider === 'deepseek') {
    if (!cfg.apiKey) {
      return {
        available: false,
        provider: 'deepseek',
        billingMode: cfg.billingMode,
        model: cfg.model,
        credentialSource: cfg.credentialSource,
        reason: 'deepseek_credential_missing',
        detail: 'DEEPSEEK_API_KEY is not configured. Direct DeepSeek API usage is metered separately and is not a fallback for the OpenCode subscription unless explicitly configured by the owner.',
      };
    }
    return { available: true, provider: 'deepseek', billingMode: cfg.billingMode, model: cfg.model, credentialSource: cfg.credentialSource, reason: null };
  }
  if (cfg.provider === 'openai-compatible') {
    if (!cfg.baseUrl || !cfg.model) {
      return {
        available: false,
        provider: 'openai-compatible',
        billingMode: cfg.billingMode,
        model: cfg.model || null,
        credentialSource: cfg.credentialSource,
        reason: 'llm_endpoint_missing',
        detail: 'AGENT_LLM_BASE_URL and AGENT_MODEL are required for an openai-compatible/local provider.',
      };
    }
    return { available: true, provider: 'openai-compatible', billingMode: cfg.billingMode, model: cfg.model, credentialSource: cfg.credentialSource, reason: null };
  }
  return { available: false, provider: cfg.provider, model: cfg.model || null, reason: 'unsupported_llm_provider', detail: `Unsupported provider: ${cfg.provider}` };
}

function normalizeMeter(meter) {
  if (!meter || typeof meter !== 'object') return null;
  const percent = Number.isFinite(Number(meter.percent)) ? Math.max(0, Math.min(100, Number(meter.percent))) : null;
  return {
    status: String(meter.status || 'unknown'),
    percent,
    remainingPercent: percent === null ? null : Math.max(0, 100 - percent),
    resetsAt: typeof meter.resetsAt === 'string' ? meter.resetsAt : null,
  };
}

export async function checkInferenceAllowance({ env = process.env, policies = null, fetchImpl = globalThis.fetch, now = new Date(), timeoutMs = 10000 } = {}) {
  const cfg = inferenceConfigFromEnv(env, policies);
  if (cfg.provider !== 'opencode') {
    return {
      available: false,
      provider: cfg.provider,
      reason: 'allowance_endpoint_not_applicable',
      note: cfg.billingMode === 'subscription_allowance' ? 'No allowance endpoint configured.' : 'Provider usage is governed by the configured local token/cost budget ledger; no subscription allowance endpoint applies.',
      checkedAt: now.toISOString(),
    };
  }
  if (!cfg.apiKey) {
    return { available: false, provider: 'opencode', reason: 'opencode_credential_missing', checkedAt: now.toISOString() };
  }
  try {
    const response = await fetchImpl(cfg.allowanceUrl, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${cfg.apiKey}`,
        accept: 'application/json',
        'user-agent': 'OpenList-Agent-Runtime/1.0',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    if (!response.ok) {
      return {
        available: false,
        provider: 'opencode',
        reason: 'allowance_unavailable',
        httpStatus: response.status,
        error: redactString(text).slice(0, 200),
        checkedAt: now.toISOString(),
      };
    }
    let parsed;
    try { parsed = JSON.parse(text); } catch { throw new Error('allowance response was not JSON'); }
    const usage = parsed?.usage || {};
    const meters = {
      rolling: normalizeMeter(usage.rolling),
      weekly: normalizeMeter(usage.weekly),
      monthly: normalizeMeter(usage.monthly),
    };
    const percents = Object.values(meters).map((meter) => meter?.percent).filter((value) => value !== null && value !== undefined);
    const maxPercent = percents.length ? Math.max(...percents) : null;
    const rateLimited = Object.values(meters).some((meter) => meter && (meter.status === 'rate-limited' || meter.status === 'rate_limited' || meter.percent >= 100));
    const highestMeter = Object.entries(meters).filter(([, meter]) => meter && meter.percent !== null).sort((a, b) => b[1].percent - a[1].percent)[0]?.[0] || null;
    const remainingPercent = maxPercent === null ? null : Math.max(0, 100 - maxPercent);
    const resetsAt = highestMeter ? meters[highestMeter]?.resetsAt || null : null;
    return {
      available: true,
      provider: 'opencode',
      source: cfg.allowanceUrl,
      checkedAt: now.toISOString(),
      meters,
      maxPercent,
      usedPercent: maxPercent,
      remainingPercent,
      highestMeter,
      resetsAt,
      rateLimited,
    };
  } catch (error) {
    return {
      available: false,
      provider: 'opencode',
      reason: 'allowance_unavailable',
      error: redactString(error instanceof Error ? error.message : String(error)).slice(0, 240),
      checkedAt: now.toISOString(),
    };
  }
}

export function evaluateAllowanceGate({ allowance, policies = null, provider = 'opencode', agentId = '', severity = 'P2' } = {}) {
  if (provider !== 'opencode') return { allowed: true, reason: 'not_applicable' };
  const cfg = policiesInference(policies).allowance;
  const soft = Number(cfg.softLimitPercent ?? 70);
  const hard = Number(cfg.hardLimitPercent ?? 90);
  const priorityAgents = new Set(cfg.priorityAgents || ['incident-response', 'production-reliability', 'data-workflow-operations', 'coordinator']);
  const discretionaryAgents = new Set(cfg.discretionaryAgents || ['performance-cost', 'quality-security', 'product-growth']);
  const incidentPriority = agentId === 'incident-response' && ['P0', 'P1'].includes(severity);
  if (!allowance || allowance.available !== true) {
    return {
      allowed: incidentPriority,
      reason: incidentPriority ? 'allowed_priority_incident_allowance_unavailable' : 'deferred_allowance_unavailable',
      priorityOnly: true,
    };
  }
  if (allowance.rateLimited) {
    return { allowed: false, reason: 'inference_allowance_rate_limited', remainingPercent: allowance.remainingPercent ?? null };
  }
  const used = Number(allowance.maxPercent);
  if (Number.isFinite(used) && used >= hard) {
    return {
      allowed: incidentPriority,
      reason: incidentPriority ? 'allowed_priority_incident_hard_limit' : 'deferred_allowance_hard_limit',
      usedPercent: used,
      remainingPercent: allowance.remainingPercent ?? null,
    };
  }
  if (Number.isFinite(used) && used >= soft) {
    const priority = priorityAgents.has(agentId) || incidentPriority;
    if (!priority || (discretionaryAgents.has(agentId) && !incidentPriority)) {
      return {
        allowed: false,
        reason: 'deferred_allowance_soft_limit',
        usedPercent: used,
        remainingPercent: allowance.remainingPercent ?? null,
      };
    }
    return {
      allowed: true,
      reason: 'allowed_priority_within_soft_limit',
      usedPercent: used,
      remainingPercent: allowance.remainingPercent ?? null,
    };
  }
  return { allowed: true, reason: 'within_allowance', usedPercent: Number.isFinite(used) ? used : null, remainingPercent: allowance.remainingPercent ?? null };
}

export function createInferenceClient({ env = process.env, policies = null, fetchImpl = globalThis.fetch, now = () => new Date(), spawnImpl = null } = {}) {
  const cfg = inferenceConfigFromEnv(env, policies);
  const status = credentialStatus(env, policies);

  async function chat({ messages, model, maxTokens, temperature = 0.2, responseFormat = 'json_object', timeoutMs } = {}) {
    if (!status.available) throw new LlmError(`${status.provider} credential is not configured (${status.reason})`, { status: 401 });
    if (cfg.provider === 'opencode') {
      const result = await runOpenCodeInference({
        messages,
        model: model || cfg.model,
        agent: cfg.agent,
        apiKey: cfg.apiKey,
        baseEnv: env,
        timeoutMs: Number(timeoutMs || cfg.timeoutMs || 60000),
        spawnImpl: spawnImpl || undefined,
      });
      return {
        ok: true,
        content: result.content,
        model: result.model,
        finishReason: null,
        usage: result.usage,
        costUsd: result.costUsd,
        providerCostUsd: result.providerCostUsd,
        provider: result.provider,
        sessionId: result.sessionId,
        receivedAt: now().toISOString(),
      };
    }
    const useGeneric = cfg.provider === 'openai-compatible';
    const url = useGeneric ? `${cfg.baseUrl}/chat/completions` : `${cfg.baseUrl}/chat/completions`;
    const body = {
      model: model || cfg.model,
      messages,
      temperature,
      max_tokens: Math.max(16, Math.min(Number(maxTokens || 900), 4096)),
      stream: false,
    };
    if (!useGeneric && responseFormat === 'json_object') body.response_format = { type: 'json_object' };
    const headers = { 'content-type': 'application/json', accept: 'application/json', 'user-agent': 'OpenList-Agent-Runtime/1.0' };
    if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
    const response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Number(timeoutMs || cfg.timeoutMs || 45000)),
    });
    const text = await response.text();
    if (!response.ok) {
      const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
      throw new LlmError(`${cfg.provider} API HTTP ${response.status}: ${text.slice(0, 300)}`, { status: response.status, retryable });
    }
    let parsed;
    try { parsed = JSON.parse(text); } catch { throw new LlmError(`${cfg.provider} API returned non-JSON response`, { status: response.status }); }
    const content = parsed?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) throw new LlmError(`${cfg.provider} API returned an empty completion`, { status: response.status });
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
      costUsd: undefined,
      provider: cfg.provider,
      receivedAt: now().toISOString(),
    };
  }

  return { status, config: cfg, chat, available: () => status.available, provider: cfg.provider, model: cfg.model };
}

// Backward-compatible alias for existing callers/tests.
export const createDeepSeekClient = createInferenceClient;

export function estimateCostUsd(usage, pricing = { input: 0.27, output: 1.1 }) {
  const input = Number(usage?.promptTokens || 0);
  const output = Number(usage?.completionTokens || 0);
  const usd = (input * Number(pricing.input || 0) + output * Number(pricing.output || 0)) / 1_000_000;
  return Math.round(usd * 1_000_000) / 1_000_000;
}

export async function verifyDeepSeekCredential({ env = process.env, policies = null, fetchImpl = globalThis.fetch, live = false, spawnImpl = null } = {}) {
  const status = credentialStatus(env, policies);
  if (!status.available) return { ...status, verified: false, allowance: await checkInferenceAllowance({ env, policies, fetchImpl }) };
  const allowance = await checkInferenceAllowance({ env, policies, fetchImpl });
  if (!live) return { ...status, verified: false, allowance, note: 'presence/allowance check only; pass --live for a bounded unattended OpenCode CLI verification call' };
  const client = createInferenceClient({ env, policies, fetchImpl, spawnImpl });
  try {
    const result = await client.chat({
      messages: [
        { role: 'system', content: 'Return only JSON: {"ok":true}. No other text.' },
        { role: 'user', content: 'credential verification' },
      ],
      maxTokens: 16,
      timeoutMs: 45000,
    });
    return { ...status, verified: true, liveModel: result.model, provider: result.provider, usage: result.usage, providerCostUsd: result.providerCostUsd ?? result.costUsd ?? null, allowance, note: 'Bounded unattended execution verified with the configured provider.' };
  } catch (error) {
    return { ...status, verified: false, allowance, error: redactString(error.message), statusCode: error.status ?? null };
  }
}

export const verifyInferenceCredential = verifyDeepSeekCredential;
