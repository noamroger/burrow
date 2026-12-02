/**
 * Which hosts go through Burrow's local Caddy, and which stay plain
 * cloudflared ingress rules. Pure helpers, no I/O.
 *
 * A host goes through Caddy when all of these hold:
 * - Caddy is available (the image ships it; a dev setup may not have it);
 * - its service is http:// or https:// (SSH, RDP, TCP, SMB and unix sockets
 *   are not HTTP: cloudflared handles them itself);
 * - its tunnel runs its connector inside Burrow (a connector running
 *   elsewhere cannot reach the sockets in this container);
 * - it has no imported cloudflared origin options Caddy has no equivalent for
 *   (kept as they are, so the host behaves exactly as before).
 *
 * Every other host is routed directly, as before load balancing existed: its
 * first backend only, no health checks.
 */
import type { ProxyMode } from '@burrow/shared';
import { serviceProtocol } from '@burrow/shared';
import type { ProxyHostRow, TunnelRow } from '../db/schema.js';
import type { CaddyHost } from './caddy-config.js';
import { hostLoadBalancing, hostUpstreams } from './upstreams.js';

export interface ProxyDecision {
  mode: ProxyMode;
  /** Why the host cannot go through Caddy (null when it does). */
  reason: string | null;
}

/** What the decision needs to know about the installation. */
export interface RoutingContext {
  /** True when Caddy runs in this container. */
  caddyAvailable: boolean;
  /** The tunnel a host is published through (`tunnelId`, or the default tunnel). */
  tunnelOf: (row: Pick<ProxyHostRow, 'tunnelId'>) => TunnelRow | undefined;
}

type RoutedRow = Pick<
  ProxyHostRow,
  'service' | 'tunnelId' | 'originRequestExtra' | 'upstreams' | 'loadBalancing'
>;

export function proxyDecision(row: RoutedRow, ctx: RoutingContext): ProxyDecision {
  if (!ctx.caddyAvailable) {
    return { mode: 'direct', reason: 'Caddy is not available in this installation.' };
  }
  if (!['http', 'https'].includes(serviceProtocol(row.service))) {
    return {
      mode: 'direct',
      reason: 'Only http:// and https:// services can have several backends.',
    };
  }
  const tunnel = ctx.tunnelOf(row);
  if (tunnel && !tunnel.runConnector) {
    return {
      mode: 'direct',
      reason: `The connector of the tunnel "${tunnel.name}" runs outside Burrow, so it cannot reach Burrow's load balancer.`,
    };
  }
  const extra = Object.keys(row.originRequestExtra ?? {});
  if (extra.length > 0) {
    return {
      mode: 'direct',
      reason: `This route keeps imported cloudflared options (${extra.join(', ')}), so it is published directly.`,
    };
  }
  return { mode: 'caddy', reason: null };
}

/** True when the host uses something only Caddy provides. */
export function needsCaddy(row: Pick<ProxyHostRow, 'service' | 'upstreams' | 'loadBalancing'>) {
  return hostUpstreams(row).length > 1 || hostLoadBalancing(row).healthCheck.enabled;
}

/** The generator's view of a host. */
export function toCaddyHost(row: ProxyHostRow): CaddyHost {
  return {
    hostname: row.hostname,
    path: row.path,
    upstreams: hostUpstreams(row),
    loadBalancing: hostLoadBalancing(row),
    noTlsVerify: row.noTlsVerify,
    httpHostHeader: row.httpHostHeader,
    originServerName: row.originServerName,
  };
}

/** The hosts Caddy must serve: enabled hosts routed through it. */
export function caddyHosts(rows: ProxyHostRow[], ctx: RoutingContext): CaddyHost[] {
  return rows.filter((r) => r.enabled && proxyDecision(r, ctx).mode === 'caddy').map(toCaddyHost);
}
