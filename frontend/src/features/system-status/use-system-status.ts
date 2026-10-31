import { useQuery } from '@tanstack/react-query';

const baseUrl = (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? '';

export type HealthSnapshot = {
  status: string;
  service: string;
  apiVersion: string;
  environment: string;
  uptimeSeconds: number;
};

export type ReadinessSnapshot = {
  status: 'ready' | 'not_ready';
  database: 'ok' | 'not_configured' | 'down';
  /** Uploads fail without a writable storage directory, even when the schema is fine. */
  storage: 'ok' | 'missing' | 'not_writable';
  latencyMs: number | null;
  databaseCode?: string;
  hint?: string;
};

/**
 * Reads both probes in one call.
 *
 * Readiness answers 503 while the database is unavailable, and 503 is the expected
 * answer during setup rather than a transport failure, so this uses fetch directly
 * and treats the parsed body as the result.
 */
export async function loadSystemStatus(): Promise<{
  api: HealthSnapshot;
  readiness: ReadinessSnapshot;
}> {
  const [apiResponse, readinessResponse] = await Promise.all([
    fetch(`${baseUrl}/api/v1/health`, { headers: { Accept: 'application/json' } }),
    fetch(`${baseUrl}/api/v1/health/ready`, { headers: { Accept: 'application/json' } }),
  ]);

  if (!apiResponse.ok) {
    throw new Error(`API answered ${apiResponse.status} on the health probe.`);
  }

  return {
    api: (await apiResponse.json()) as HealthSnapshot,
    readiness: (await readinessResponse.json()) as ReadinessSnapshot,
  };
}

export function useSystemStatus() {
  return useQuery({
    queryKey: ['system-status'],
    queryFn: loadSystemStatus,
    refetchInterval: 15_000,
    retry: 0,
  });
}
