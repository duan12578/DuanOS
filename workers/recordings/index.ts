// Private binding only. Before activation bind the same KV and bridge/Gemini
// configuration as Pages. Cut over at Pacific midnight with old writers drained.
import type { Env } from '../../functions/_lib/types.ts';
import { advanceImport } from '../../functions/api/fanear/import.ts';
import {
  BUDGET_BACKLOG_DAILY, BUDGET_DAILY_HARD, BUDGET_MIN_INTERVAL_MS,
  getMsUntilNextPacificMidnight, getPacificDayKey,
} from '../../functions/api/fanear/asr/v1/audio/budget.ts';

export interface State {
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
  storage: {
    get<T>(key: string): Promise<T | undefined>;
    put(key: string, value: unknown): Promise<void>;
    setAlarm(at: number): Promise<void>;
  };
}
type Job = { id: string; attempts: number; next: number; status: string };
type Counter = { day: string; total: number; backlog: number; last: number };
type Lease = { token: string; until: number };
export const MAX_CHECKS = 60;

export class RecordingCoordinator {
  private state: State;
  private env: Env;
  constructor(state: State, env: Env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    const op = new URL(request.url).pathname;
    const body = await request.json() as Record<string, unknown>;
    const db = this.state.storage;
    return this.state.blockConcurrencyWhile(async () => {
      const now = Date.now();
      if (op === '/reserve') {
        const day = getPacificDayKey(now);
        let counter = await db.get<Counter>('counter');
        if (!counter || counter.day !== day) {
          const raw = await this.env.DUANOS_KV.get('asr-budget:' + day);
          const seed = raw ? JSON.parse(raw) : {};
          counter = { day, total: seed.total ?? 0, backlog: seed.backlog ?? 0, last: counter?.last ?? 0 };
          if (![counter.total, counter.backlog].every(n => Number.isSafeInteger(n) && n >= 0)) {
            throw new Error('Invalid budget snapshot');
          }
        }
        const backlog = body.priority === 'backlog';
        const retryAt = now + getMsUntilNextPacificMidnight(now);
        if (counter.total >= BUDGET_DAILY_HARD || (backlog && counter.backlog >= BUDGET_BACKLOG_DAILY)) {
          return Response.json({ allowed: false, reason: 'daily-limit', retryAt });
        }
        if (now - counter.last < BUDGET_MIN_INTERVAL_MS) {
          return Response.json({ allowed: false, reason: 'min-interval', retryAt: counter.last + BUDGET_MIN_INTERVAL_MS });
        }
        await db.put('counter', { day, total: counter.total + 1, backlog: counter.backlog + Number(backlog), last: now });
        return Response.json({ allowed: true });
      }
      if (op === '/claim' || op === '/finish') {
        const lease = await db.get<Lease>('lease');
        if (op === '/claim') {
          if (lease && lease.until > now) return Response.json(false);
          await db.put('lease', { token: body.token, until: now + 300_000 });
        } else if (lease && lease.token === body.token) {
          await db.put('lease', { token: '', until: body.changed ? now + 90_000 : 0 });
        }
        return Response.json(true);
      }
      const job = await db.get<Job>('job');
      if (op === '/schedule' && !job && typeof body.id === 'string') {
        const next = now + 5000;
        await db.setAlarm(next);
        await db.put('job', { id: body.id, attempts: 0, next, status: 'processing' });
        return Response.json('processing');
      }
      return Response.json(job?.status ?? null);
    });
  }

  async alarm(): Promise<void> {
    const db = this.state.storage;
    const job = await db.get<Job>('job');
    if (!job || job.status !== 'processing') return;
    if (Date.now() < job.next) return db.setAlarm(job.next);
    if (job.attempts >= MAX_CHECKS) {
      await db.put('job', { ...job, status: 'timeout' });
      return;
    }
    job.attempts++;
    // Arm before I/O so a crash cannot orphan the job. Never retry an
    // uncertain append with a different recording_id.
    job.next = Date.now() + Math.min(60_000, 5000 * 2 ** job.attempts);
    await db.setAlarm(job.next);
    await db.put('job', job);
    try {
      const response = await advanceImport(this.env, job.id);
      const result = await response.json() as { status?: string };
      if (response.ok && (result.status === 'done' || result.status === 'failed')) {
        job.status = result.status;
      }
    } catch { /* bounded retry on temporary transport or KV failures */ }
    if (job.status === 'processing' && job.attempts >= MAX_CHECKS) job.status = 'timeout';
    if (job.status !== 'processing') await db.put('job', job);
  }
}

export default { fetch: () => new Response(null, { status: 404 }) };
