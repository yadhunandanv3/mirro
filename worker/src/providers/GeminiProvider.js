import { GoogleGenAI } from '@google/genai';
import { ProviderError, parseRetryAfter } from './errors.js';

/**
 * Google Gemini behind the provider interface:
 *   generate({ task, system, user, schema, signal, timeoutMs }) -> { data, usage, status, latencyMs }
 *
 * Free-tier rules this file keeps:
 *  - the SDK's own retry loop is DISABLED (`attempts: 1`): every request is reserved in ai_usage_log by the engine first, and
 *    a hidden retry would be an uncounted request;
 *  - structured output is requested with `responseMimeType: application/json` plus a response schema, then ALWAYS validated
 *    again by the caller (the model is untrusted);
 *  - the key is only ever held here in memory and is never logged; error messages are scrubbed of it.
 */
export class GeminiProvider {
  constructor({ apiKey, model, client }) {
    if (!apiKey) throw new ProviderError('unavailable', 'GEMINI_API_KEY is not configured');
    if (!model) throw new ProviderError('unavailable', 'GEMINI_MODEL is not configured');
    this.name = 'gemini';
    this.model = model;
    this._apiKey = apiKey;
    this.client = client ?? new GoogleGenAI({ apiKey, httpOptions: { retryOptions: { attempts: 1 } } });
  }

  _scrub(text) {
    return String(text ?? '').split(this._apiKey).join('[REDACTED]');
  }

  async generate({ system, user, schema, signal, timeoutMs = 45_000, maxOutputTokens = 8192 }) {
    const started = Date.now();
    const timer = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timer]) : timer;
    let response;
    try {
      response = await this.client.models.generateContent({
        model: this.model,
        contents: [{ role: 'user', parts: [{ text: user }] }],
        config: {
          systemInstruction: system,
          temperature: 0.2,
          maxOutputTokens,
          responseMimeType: 'application/json',
          responseSchema: schema,
          abortSignal: combined,
        },
      });
    } catch (err) {
      const mapped = this._mapError(err, combined, timer);
      mapped.latencyMs = Date.now() - started;
      throw mapped;
    }
    const latencyMs = Date.now() - started;
    const usage = { promptTokens: response.usageMetadata?.promptTokenCount ?? null, outputTokens: response.usageMetadata?.candidatesTokenCount ?? null };
    const candidate = response.candidates?.[0];
    if (!candidate && response.promptFeedback?.blockReason) throw new ProviderError('client', `The request was blocked by the provider (${response.promptFeedback.blockReason})`, { status: 200, usage });
    if (candidate?.finishReason && !['STOP', 'FINISH_REASON_UNSPECIFIED'].includes(candidate.finishReason)) {
      throw new ProviderError('invalid', `The model stopped early (${candidate.finishReason}); the output is unusable`, { status: 200, usage });
    }
    const text = response.text ?? candidate?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new ProviderError('invalid', 'The model did not return valid JSON', { status: 200, usage });
    }
    return { data, usage, status: 200, latencyMs };
  }

  _mapError(err, combined, timer) {
    if (timer.aborted || err?.name === 'TimeoutError') return new ProviderError('timeout', 'The AI provider did not answer in time');
    if (combined.aborted) return new ProviderError('network', 'The request was canceled');
    const status = Number(err?.status ?? err?.code);
    const message = this._scrub(err?.message ?? 'provider error').slice(0, 300);
    if (status === 429) {
      const retry = err?.headers?.get?.('retry-after') ?? err?.response?.headers?.get?.('retry-after') ?? null;
      return new ProviderError('rate_limited', 'The AI provider rate limit was reached', { status, retryAfterMs: parseRetryAfter(retry) ?? parseRetryDelayFromBody(message) });
    }
    if (status === 401 || status === 403) return new ProviderError('auth', 'The AI provider rejected the credentials or the model is not permitted for this key', { status });
    if (status >= 500) return new ProviderError('server', `The AI provider had a server error (${status})`, { status });
    if (status >= 400) return new ProviderError('client', `The AI provider refused the request (${status}): ${message}`, { status });
    return new ProviderError('network', 'The AI provider could not be reached');
  }
}

/** Gemini often states a retry delay inside the error body ("retryDelay": "17s"). */
function parseRetryDelayFromBody(message) {
  const m = /retryDelay"?\s*:\s*"?(\d+(?:\.\d+)?)s/i.exec(message);
  return m ? Math.min(Number(m[1]) * 1000, 600_000) : null;
}
