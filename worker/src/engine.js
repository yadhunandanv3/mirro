import { randomUUID } from 'node:crypto';
import { getBoardAccess } from '@mirro/shared/access';
import { can } from '@mirro/shared/roles';
import { jobFor } from './jobs/index.js';
import { JobError } from './jobs/errors.js';
import { ProviderError } from './providers/errors.js';
import { backoffMs } from './services/backoff.js';
import { createJobStore } from './services/jobStore.js';
import { createQuota } from './services/quota.js';
import { createRealtimeClient, RealtimeError } from './services/realtimeClient.js';

const QUEUED_TTL_MS = 15 * 60_000;
const REAP_EVERY_MS = 5000;

const outcomeOf = (err) => ({ rate_limited: 'rate_limited', server: 'server_error', timeout: 'timeout', network: 'network', invalid: 'invalid_output' })[err.kind] ?? 'client_error';

/**
 * The AI job engine of the worker process:
 *   poll -> atomically claim -> (read the board through realtime) -> provider call (quota reserved first) -> validate with Zod
 *   -> semantic checks -> deterministic layout -> hand the operations to realtime, which applies them atomically.
 * The worker never touches a Y.Doc and holds no database transaction while the provider thinks.
 */
export function createEngine({ pool, config, provider, logger, fetchImpl, random = Math.random }) {
  const eng = config.aiEngine;
  const workerId = eng.workerId;
  const store = createJobStore(pool, { workerId, leaseMs: eng.leaseMs });
  const quota = createQuota({ pool, rpmLimit: eng.rpmLimit, dailyLimit: eng.dailyLimit, model: provider.model });
  const realtime = createRealtimeClient({ baseUrl: config.realtimeUrl, secret: config.internalSecret, fetchImpl });
  const running = new Set();
  let timer = null;
  let reapTimer = null;
  let stopped = true;
  let cooldownUntil = 0; // after a 429 from the provider nobody asks again before this moment

  const log = (level, msg, extra) => logger?.[level]?.(msg, extra);
  const delayFor = (job, retryAfterMs) => backoffMs(job.attempts, { base: eng.backoffBaseMs, max: eng.backoffMaxMs, retryAfterMs, random });

  /** Retry later, or fail for good when the attempt budget is used. */
  async function retryOrFail(job, { code, message, retryAfterMs = null, stage = 'queued' }) {
    if (job.attempts >= eng.maxAttempts) {
      await store.fail(job.id, code, `${message} (gave up after ${job.attempts} attempts)`);
      log('warn', 'ai job failed after retries', { jobId: job.id, code });
      return;
    }
    const delayMs = delayFor(job, retryAfterMs);
    await store.requeue(job.id, { delayMs, stage, errorCode: code, errorMessage: `${message}. Retrying automatically.` });
    log('info', 'ai job will be retried', { jobId: job.id, code, inMs: Math.round(delayMs), attempt: job.attempts });
  }

  async function runJob(job) {
    const impl = jobFor(job.type);
    const ctl = new AbortController();
    let lost = false;
    const beat = setInterval(async () => {
      try {
        if (!(await store.heartbeat(job.id))) {
          lost = true;
          ctl.abort();
        }
      } catch {
        /* a failed heartbeat is retried at the next beat; the lease only expires if they keep failing */
      }
    }, Math.max(200, Math.floor(eng.leaseMs / 3)));
    beat.unref?.();
    const stage = async (name, progress, status = 'running') => {
      const s = await store.setStage(job.id, name, progress, status);
      if (!s.held) {
        lost = true;
        throw new LeaseLost();
      }
      if (s.cancel) throw new Canceled();
    };
    try {
      if (!impl) return void (await store.fail(job.id, 'unsupported', `Unsupported job type ${job.type}`));
      // 1. the requester must still be an editor
      const access = await getBoardAccess(pool, job.requested_by, job.board_id);
      if (!access.exists || access.deleted || !access.role || !can(access.role, 'ai.run')) {
        await store.cancel(job.id, 'permission_revoked', 'You no longer have permission to use AI on this board');
        return undefined;
      }
      let plan = job.result?.plan ?? null;
      if (!plan) {
        // 2. read the board (as the requester)
        await stage('reading', 15);
        let objects;
        try {
          objects = await realtime.listObjects({ boardId: job.board_id, actorUserId: job.requested_by });
        } catch (err) {
          if (err instanceof RealtimeError && (err.status === 403 || err.status === 404)) {
            await store.cancel(job.id, 'permission_revoked', 'You no longer have access to this board');
            return undefined;
          }
          if (err instanceof RealtimeError && err.transient) return void (await retryOrFail(job, { code: 'realtime_unavailable', message: 'The board service is not reachable' }));
          throw err;
        }
        const input = impl.prepare({ objects, params: job.params });
        if (impl.skipModel?.(input)) {
          await store.succeedWithoutChange(job.id, impl.emptyResult());
          return undefined;
        }
        // 3. provider call, quota reserved first
        const wait = cooldownUntil - Date.now();
        if (wait > 0) return void (await store.requeue(job.id, { delayMs: wait, stage: 'waiting_quota', countAttempt: false, errorCode: 'rate_limited', errorMessage: 'The AI service asked us to slow down. Waiting.' }));
        const reservation = await quota.reserve(job.id);
        if (!reservation.ok) {
          if (reservation.reason === 'daily') {
            await store.fail(job.id, 'quota_exhausted', `The daily AI request budget (${eng.dailyLimit}) is used up. It resets at 00:00 UTC.`);
            return undefined;
          }
          const delayMs = Math.max(250, reservation.retryAt.getTime() - Date.now());
          await store.requeue(job.id, { delayMs, stage: 'waiting_quota', countAttempt: false, errorCode: 'rate_limited', errorMessage: `Waiting for the AI quota (${eng.rpmLimit} requests per minute)` });
          return undefined;
        }
        await stage('generating', 40);
        let generated;
        try {
          generated = await provider.generate({ system: impl.system, user: impl.userPrompt(input), schema: impl.schema, signal: ctl.signal, timeoutMs: eng.llmTimeoutMs });
          await quota.finish(reservation.id, { outcome: 'ok', httpStatus: generated.status, usage: generated.usage, latencyMs: generated.latencyMs });
        } catch (err) {
          if (err instanceof ProviderError) {
            await quota.finish(reservation.id, { outcome: outcomeOf(err), httpStatus: err.status, usage: err.usage, latencyMs: err.latencyMs }).catch(() => {});
            if (lost) throw new LeaseLost();
            if (err.kind === 'rate_limited') cooldownUntil = Date.now() + Math.min(eng.backoffMaxMs, err.retryAfterMs ?? eng.backoffBaseMs);
            if (err.retryable) return void (await retryOrFail(job, { code: err.kind === 'rate_limited' ? 'rate_limited' : 'provider_error', message: err.message, retryAfterMs: err.retryAfterMs, stage: err.kind === 'rate_limited' ? 'waiting_quota' : 'queued' }));
            await store.fail(job.id, err.kind === 'invalid' ? 'invalid_output' : err.kind === 'unavailable' ? 'ai_unavailable' : `provider_${err.kind}`, err.message);
            return undefined;
          }
          throw err;
        }
        // 4. validate (never retried: asking again would only spend quota on the same kind of answer)
        await stage('validating', 70);
        log('info', 'ai provider answered', { jobId: job.id, type: job.type, ms: generated.latencyMs, tokens: generated.usage });
        const parsed = impl.outputSchema.safeParse(generated.data);
        if (!parsed.success) throw new JobError('invalid_output', `The AI answer did not match the expected format (${parsed.error.issues[0]?.path.join('.') || 'root'}: ${parsed.error.issues[0]?.message ?? 'invalid'})`);
        const valid = impl.validate(parsed.data, input);
        const planned = impl.plan(valid, input);
        plan = { ops: planned.ops, bounds: planned.bounds, meta: planned.meta, ...(planned.summary ? { summary: planned.summary } : {}) };
        if (!(await store.savePlan(job.id, plan))) throw new LeaseLost();
      }
      // 5. hand the operations to realtime
      await stage('applying', 85, 'applying');
      try {
        await realtime.apply({ boardId: job.board_id, actorUserId: job.requested_by, body: { jobId: job.id, workerId, type: job.type, ops: plan.ops, bounds: plan.bounds, meta: plan.meta, summary: plan.summary } });
        log('info', 'ai job applied', { jobId: job.id, type: job.type });
      } catch (err) {
        if (!(err instanceof RealtimeError)) throw err;
        if (err.status === 409 || err.status === 403 || err.status === 404) return undefined; // lease lost, canceled or permission revoked: realtime already settled the job
        if (err.status === 400 || err.status === 422) return void (await store.fail(job.id, 'apply_rejected', `The board service rejected the AI result: ${err.message}`));
        // an ambiguous outcome: the commit may have happened. Look before retrying.
        const now = await store.get(job.id);
        if (now?.status === 'succeeded') return undefined;
        await retryOrFail(job, { code: 'apply_failed', message: `The result could not be applied (${err.message})` });
      }
      return undefined;
    } catch (err) {
      if (err instanceof LeaseLost || lost) {
        log('warn', 'ai job lease lost; stopping without writing', { jobId: job.id });
        return undefined;
      }
      if (err instanceof Canceled) {
        await store.cancel(job.id, 'canceled', 'The job was canceled');
        return undefined;
      }
      if (err instanceof JobError) {
        await store.fail(job.id, err.code, err.message);
        return undefined;
      }
      log('error', 'ai job crashed', { jobId: job.id, err });
      await store.fail(job.id, 'internal_error', 'The AI job failed unexpectedly');
      return undefined;
    } finally {
      clearInterval(beat);
    }
  }

  async function tick() {
    if (stopped) return;
    while (running.size < 2) {
      const job = await store.claim();
      if (!job) break;
      const p = runJob(job).finally(() => running.delete(p));
      running.add(p);
    }
  }

  return {
    workerId,
    store,
    quota,
    provider,
    realtime,
    runJob,
    reap: () => store.reap({ maxAttempts: eng.maxAttempts, queuedTtlMs: QUEUED_TTL_MS }),
    tick,
    start() {
      stopped = false;
      timer = setInterval(() => void tick().catch((err) => log('error', 'ai poll failed', { err })), eng.pollMs);
      reapTimer = setInterval(() => void store.reap({ maxAttempts: eng.maxAttempts, queuedTtlMs: QUEUED_TTL_MS }).catch((err) => log('error', 'ai reap failed', { err })), REAP_EVERY_MS);
      timer.unref?.();
      reapTimer.unref?.();
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      clearInterval(reapTimer);
      await Promise.allSettled([...running]);
    },
    get activeJobs() {
      return running.size;
    },
    newId: randomUUID,
  };
}

class LeaseLost extends Error {}
class Canceled extends Error {}
