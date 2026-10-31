import { StatusBadge, type StatusTone } from '../../components/ui/StatusBadge';
import { useSystemStatus, type ReadinessSnapshot } from './use-system-status';

const databaseCopy: Record<ReadinessSnapshot['database'], { tone: StatusTone; label: string }> = {
  ok: { tone: 'success', label: 'Connected' },
  not_configured: { tone: 'warning', label: 'Not configured' },
  down: { tone: 'danger', label: 'Unreachable' },
};

const storageCopy: Record<ReadinessSnapshot['storage'], { tone: StatusTone; label: string }> = {
  ok: { tone: 'success', label: 'Writable' },
  missing: { tone: 'warning', label: 'Not created' },
  not_writable: { tone: 'danger', label: 'Not writable' },
};

/**
 * Live wiring check for the scaffold: proves the browser reaches the API through the
 * dev proxy and reports the database and upload-storage state instead of hiding it.
 */
export function SystemStatusCard() {
  const { data, isPending, isError, error, refetch, isFetching } = useSystemStatus();

  return (
    <section
      aria-labelledby="system-status-heading"
      className="rounded-lg border border-hairline bg-surface p-5 shadow-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="system-status-heading" className="text-base font-semibold text-ink">
          System status
        </h2>
        <button
          type="button"
          onClick={() => void refetch()}
          disabled={isFetching}
          className="rounded-md border border-hairline px-3 py-1.5 text-sm font-medium text-ink-muted hover:bg-surface-muted hover:text-ink disabled:cursor-wait disabled:opacity-60"
        >
          {isFetching ? 'Re-checking…' : 'Re-check'}
        </button>
      </div>

      {isPending ? (
        <p role="status" className="mt-4 text-sm text-ink-muted">
          Contacting the API&hellip;
        </p>
      ) : null}

      {isError ? (
        <div className="mt-4 rounded-md bg-red-50 p-4 ring-1 ring-red-200 ring-inset">
          <StatusBadge tone="danger" label="API offline" srPrefix="Backend" />
          <p className="mt-2 text-sm text-ink">
            The browser could not reach the API. Start it with <Code>npm run dev</Code> from the
            repository root.
          </p>
          <p className="mt-1 text-xs text-ink-muted">
            {error instanceof Error ? error.message : String(error)}
          </p>
        </div>
      ) : null}

      {data ? (
        <dl className="mt-4 grid grid-cols-1 gap-x-6 gap-y-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1">
            <dt className="text-xs font-medium tracking-wide text-ink-muted uppercase">API</dt>
            <dd className="flex items-center gap-2">
              <StatusBadge tone="success" label="Online" srPrefix="Backend" />
              <span className="text-sm text-ink-muted">
                {data.api.apiVersion} &middot; up {formatUptime(data.api.uptimeSeconds)}
              </span>
            </dd>
          </div>

          <div className="flex flex-col gap-1">
            <dt className="text-xs font-medium tracking-wide text-ink-muted uppercase">Database</dt>
            <dd className="flex items-center gap-2">
              <StatusBadge
                tone={databaseCopy[data.readiness.database].tone}
                label={databaseCopy[data.readiness.database].label}
                srPrefix="Database"
              />
              {data.readiness.latencyMs !== null ? (
                <span className="text-sm text-ink-muted">{data.readiness.latencyMs} ms</span>
              ) : null}
            </dd>
          </div>

          <div className="flex flex-col gap-1">
            <dt className="text-xs font-medium tracking-wide text-ink-muted uppercase">
              Upload storage
            </dt>
            <dd className="flex items-center gap-2">
              <StatusBadge
                tone={storageCopy[data.readiness.storage].tone}
                label={storageCopy[data.readiness.storage].label}
                srPrefix="Upload storage"
              />
              <span className="text-sm text-ink-muted">photos and signatures</span>
            </dd>
          </div>

          {data.readiness.hint ? (
            <p className="sm:col-span-2 rounded-md bg-amber-50 p-3 text-sm text-warning ring-1 ring-amber-200 ring-inset">
              {data.readiness.hint}
            </p>
          ) : null}

          {data.readiness.databaseCode ? (
            <p className="sm:col-span-2 text-xs text-ink-muted">
              PostgreSQL driver code: <Code>{data.readiness.databaseCode}</Code>
            </p>
          ) : null}
        </dl>
      ) : null}
    </section>
  );
}

function formatUptime(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function Code({ children }: { children: string }) {
  return (
    <code className="rounded-xs bg-surface-muted px-1.5 py-0.5 text-xs text-ink">{children}</code>
  );
}
