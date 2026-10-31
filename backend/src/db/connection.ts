import knex from 'knex';
import type { Knex } from 'knex';

import { env } from '../config/env.js';
import { buildKnexConfig } from './knex-config.js';

/**
 * The pool is created on first use, not at import time. The API process therefore
 * starts while PostgreSQL is still being installed and reports the database as
 * unavailable through /health/ready instead of crashing on boot.
 */

let instance: Knex | null = null;

export function isDatabaseConfigured(): boolean {
  return Boolean(env.DATABASE_URL);
}

export function getKnex(): Knex {
  instance ??= knex(buildKnexConfig());
  return instance;
}

export async function closeKnex(): Promise<void> {
  if (!instance) return;
  const current = instance;
  instance = null;
  await current.destroy();
}

export type DatabaseProbe =
  | { readonly status: 'ok'; readonly latencyMs: number }
  | { readonly status: 'not_configured' }
  | { readonly status: 'down'; readonly code: string; readonly latencyMs: number };

const PROBE_TIMEOUT_MS = 2_000;

/**
 * Read-only liveness check used by the readiness endpoint. The driver error code
 * is surfaced, the connection string never is.
 */
export async function probeDatabase(): Promise<DatabaseProbe> {
  if (!isDatabaseConfigured()) return { status: 'not_configured' };

  const startedAt = performance.now();
  try {
    await withTimeout(getKnex().raw('select 1'), PROBE_TIMEOUT_MS);
    return { status: 'ok', latencyMs: roundLatency(startedAt) };
  } catch (error) {
    return { status: 'down', code: driverErrorCode(error), latencyMs: roundLatency(startedAt) };
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('PROBE_TIMEOUT')), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function driverErrorCode(error: unknown): string {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string')
    return error.code;
  if (error instanceof Error && error.message === 'PROBE_TIMEOUT') return 'ETIMEDOUT';
  return 'EUNKNOWN';
}

function roundLatency(startedAt: number): number {
  return Math.round(performance.now() - startedAt);
}
