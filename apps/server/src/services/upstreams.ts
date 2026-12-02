/**
 * Backends of a proxy host. Pure helpers, no I/O.
 *
 * A host always has at least one backend: its `service`. Rows written before
 * load balancing existed (or by code paths that only set `service`) have an
 * empty `upstreams` column; they are read as a single backend.
 */
import {
  DEFAULT_LOAD_BALANCING,
  loadBalancingSchema,
  normalizeUpstreamUrl,
  type LoadBalancing,
  type ProxyHostParsedInput,
  type Upstream,
} from '@burrow/shared';
import type { ProxyHostRow } from '../db/schema.js';

/** The backends of a host, never empty. */
export function hostUpstreams(row: Pick<ProxyHostRow, 'service' | 'upstreams'>): Upstream[] {
  const list = Array.isArray(row.upstreams) ? row.upstreams : [];
  return list.length > 0 ? list : [{ url: row.service, weight: 1 }];
}

/** The load balancing settings of a host (defaults when the stored value is unreadable). */
export function hostLoadBalancing(row: Pick<ProxyHostRow, 'loadBalancing'>): LoadBalancing {
  const parsed = loadBalancingSchema.safeParse(row.loadBalancing);
  return parsed.success ? parsed.data : DEFAULT_LOAD_BALANCING;
}

/**
 * Backends and load balancing of a host from API input. Omitted `upstreams`
 * mean "one backend, the service", except on update when the service did not
 * change: the current backends are kept, so a client that only knows the
 * `service` field cannot drop them by accident. Omitted `loadBalancing` keeps
 * the current settings.
 */
export function resolveBackends(
  input: Pick<ProxyHostParsedInput, 'service' | 'upstreams' | 'loadBalancing'>,
  current?: Pick<ProxyHostRow, 'service' | 'upstreams' | 'loadBalancing'>,
): { service: string; upstreams: Upstream[]; loadBalancing: LoadBalancing } {
  let upstreams: Upstream[];
  if (input.upstreams && input.upstreams.length > 0) {
    upstreams = input.upstreams.map((u) => ({ url: u.url.trim(), weight: u.weight }));
  } else {
    const service = input.service!.trim();
    const kept = current ? hostUpstreams(current) : [];
    upstreams =
      kept.length > 1 && normalizeUpstreamUrl(kept[0]!.url) === normalizeUpstreamUrl(service)
        ? kept
        : [{ url: service, weight: 1 }];
  }
  const loadBalancing =
    input.loadBalancing ?? (current ? hostLoadBalancing(current) : DEFAULT_LOAD_BALANCING);
  return { service: upstreams[0]!.url, upstreams, loadBalancing };
}
