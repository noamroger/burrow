import type { HealthState, ProxyHost } from '@burrow/shared';
import { useHostUpstreams } from '../api/queries';
import { t } from '../i18n';
import { StatusDot, type Tone } from './ui/Badge';
import { Tooltip } from './ui/Tooltip';

const TONE: Record<HealthState, Tone> = { up: 'success', down: 'danger', unknown: 'neutral' };

/** True when the host has something live to show: several backends or a health check. */
export function hasBackendStatus(host: ProxyHost): boolean {
  return (
    host.proxy.mode === 'caddy' &&
    (host.upstreams.length > 1 || host.loadBalancing.healthCheck.enabled)
  );
}

/**
 * The backends of a load-balanced host, each with a live dot: green gets
 * traffic, red failed its health check (or a recent request), grey unknown.
 */
export function BackendStatus({ host }: { host: ProxyHost }) {
  const live = useHostUpstreams(host.id, hasBackendStatus(host) && host.enabled);
  const byUrl = new Map((live.data?.upstreams ?? []).map((u) => [u.url, u]));
  return (
    <ul className="space-y-1" aria-label={t('hosts.backends', { count: host.upstreams.length })}>
      {host.upstreams.map((u) => {
        const s = byUrl.get(u.url);
        const state: HealthState = s?.state ?? 'unknown';
        const details = [
          live.data && !live.data.available
            ? t('host.lb.status.unavailable')
            : t(`host.lb.status.${state}`),
          s && s.fails > 0 ? t('host.lb.status.fails', { count: s.fails }) : null,
        ]
          .filter(Boolean)
          .join(' · ');
        return (
          <li key={u.url} className="flex min-w-0 items-center gap-2">
            <Tooltip content={details}>
              <span className="inline-flex shrink-0 items-center" data-state={state}>
                <StatusDot tone={TONE[state]} />
                <span className="sr-only">{details}</span>
              </span>
            </Tooltip>
            <code className="truncate font-mono text-xs text-fg-muted" title={u.url}>
              {u.url}
            </code>
            {s && s.activeRequests > 0 ? (
              <span className="shrink-0 text-xs text-fg-muted tabular-nums">
                {t('host.lb.status.requests', { count: s.activeRequests })}
              </span>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
