import { z } from 'zod';

export const LOCK_STRATEGIES = [
  'pessimistic_nowait',
  'pessimistic_skip_locked',
  'optimistic_cas',
  'redis_gate_db_commit',
  'serializable_ssi',
] as const;

export const LockStrategySchema = z.enum(LOCK_STRATEGIES);
export type LockStrategy = z.infer<typeof LockStrategySchema>;

export const DEFAULT_LOCK_STRATEGY: LockStrategy = 'pessimistic_nowait';
