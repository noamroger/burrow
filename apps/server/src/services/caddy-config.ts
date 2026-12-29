/**
 * Build Caddy's complete JSON configuration from the proxy hosts. Pure, no
 * I/O: everything is unit tested. Burrow is the source of truth; the result is
 * sent as a whole to Caddy's admin API (`POST /load`), never patched.
 *
 * ```
 * cloudflared ──► Caddy (one route per host: Host + path) ──► backends
 * ```
 *
 * Field names follow Caddy's JSON structure (checked against the Caddy
 * v2.11 sources): `apps.http.servers.*.routes[].handle[]` with a
 * `reverse_proxy` handler (`upstreams[].dial`, `load_balancing`,
 * `health_checks.active|passive`, `transport.tls`).
 */
import type { LoadBalancing, Upstream } from '@burrow/shared';

/** What the generator needs from a host routed through Caddy. */
export interface CaddyHost {
  hostname: string;
  /** Path regex (same meaning as in the cloudflared ingress rule). Empty: every path. */
  path: string;
  upstreams: Upstream[];
  loadBalancing: LoadBalancing;
  /** Skip TLS certificate checks of https backends ("No TLS Verify"). */
  noTlsVerify: boolean;
  /** Host header sent to the backends instead of the public hostname. */
  httpHostHeader: string;
  /** TLS server name (SNI) used for https backends. */
  originServerName: string;
}

export interface CaddyConfigOptions {
  /**
   * Caddy network address of the HTTP listener cloudflared connects to, e.g.
   * `unix//tmp/burrow/caddy.sock|0600` or `127.0.0.1:8090`.
   */
  listen: string;
  /** Caddy network address of the admin API, e.g. `unix//tmp/burrow/admin.sock|0600`. */
  adminListen: string;
  /** Secret for the sticky-session cookie (`cookie` policy). */
  cookieSecret: string;
}

/** Name of the sticky-session cookie set by the `cookie` policy. */
export const LB_COOKIE_NAME = 'burrow_lb';

/** How long Caddy keeps trying other backends when one fails (several backends only). */
export const TRY_DURATION = '5s';

/** How long a backend that failed a request is avoided (passive health check). */
export const PASSIVE_FAIL_DURATION = '30s';

type Json = Record<string, unknown>;

/** `http://10.0.0.5:8080/` → `10.0.0.5:8080`; the default port of the scheme is added. */
export function dialAddress(url: string): string {
  const u = new URL(url.trim());
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  return `${u.hostname}:${port}`;
}

function isHttps(host: CaddyHost): boolean {
  return host.upstreams.some((u) => u.url.trim().toLowerCase().startsWith('https://'));
}

/** Caddy selection policy for a Burrow policy. */
export function selectionPolicy(host: CaddyHost, cookieSecret: string): Json {
  const { policy } = host.loadBalancing;
  switch (policy) {
    case 'round_robin': {
      const weights = host.upstreams.map((u) => u.weight);
      // Weights only exist on weighted_round_robin (which needs two backends or more).
      return weights.length > 1 && new Set(weights).size > 1
        ? { policy: 'weighted_round_robin', weights }
        : { policy: 'round_robin' };
    }
    case 'first':
      return { policy: 'first' };
    case 'least_conn':
      return { policy: 'least_conn' };
    case 'ip_hash':
      // `ip_hash` hashes the socket address, always cloudflared (local) here.
      // `client_ip_hash` uses the visitor IP from the trusted headers instead.
      return { policy: 'client_ip_hash' };
    case 'cookie':
      return { policy: 'cookie', name: LB_COOKIE_NAME, secret: cookieSecret };
  }
}

/** The `health_checks` block, or undefined when there is nothing to check. */
function healthChecks(host: CaddyHost): Json | undefined {
  const hc = host.loadBalancing.healthCheck;
  const out: Json = {};
  if (hc.enabled) {
    const active: Json = { uri: hc.path, interval: hc.interval, timeout: hc.timeout };
    if (hc.expectStatus !== null) active.expect_status = hc.expectStatus;
    // Ask for the site the backend serves, like real traffic does.
    const hostHeader = host.httpHostHeader || (host.hostname.includes('*') ? '' : host.hostname);
    if (hostHeader) active.headers = { Host: [hostHeader] };
    out.active = active;
  }
  // With several backends, one that refuses a request is set aside for a while.
  if (host.upstreams.length > 1) out.passive = { fail_duration: PASSIVE_FAIL_DURATION };
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The `reverse_proxy` handler of a host. */
export function reverseProxyHandler(host: CaddyHost, cookieSecret: string): Json {
  const handler: Json = {
    handler: 'reverse_proxy',
    upstreams: host.upstreams.map((u) => ({ dial: dialAddress(u.url) })),
  };
  if (host.upstreams.length > 1) {
    handler.load_balancing = {
      selection_policy: selectionPolicy(host, cookieSecret),
      try_duration: TRY_DURATION,
    };
  }
  const checks = healthChecks(host);
  if (checks) handler.health_checks = checks;
  if (isHttps(host)) {
    const tls: Json = {};
    if (host.noTlsVerify) tls.insecure_skip_verify = true;
    if (host.originServerName) tls.server_name = host.originServerName;
    handler.transport = { protocol: 'http', tls };
  }
  // Since 2.11, Caddy rewrites Host to the upstream address for https
  // backends. Keep the public hostname, as for http backends and as the
  // README documents, unless an override is set.
  const hostHeader = host.httpHostHeader || (isHttps(host) ? '{http.request.hostport}' : '');
  if (hostHeader) {
    handler.headers = { request: { set: { Host: [hostHeader] } } };
  }
  return handler;
}

/** Evaluation order, the same as cloudflared's ingress (see ingress.ts). */
function compareHosts(a: CaddyHost, b: CaddyHost): number {
  const wa = a.hostname.includes('*') ? 1 : 0;
  const wb = b.hostname.includes('*') ? 1 : 0;
  if (wa !== wb) return wa - wb;
  const ha = a.hostname.toLowerCase();
  const hb = b.hostname.toLowerCase();
  if (ha !== hb) return ha < hb ? -1 : 1;
  if (!a.path !== !b.path) return a.path ? -1 : 1; // path-specific before path-less
  return b.path.length - a.path.length; // longer (more specific) path first
}

/** One route per host: match Host (and path), then proxy. */
export function caddyRoute(host: CaddyHost, cookieSecret: string): Json {
  const match: Json = { host: [host.hostname.toLowerCase()] };
  if (host.path) match.path_regexp = { pattern: host.path };
  return {
    match: [match],
    handle: [reverseProxyHandler(host, cookieSecret)],
    terminal: true,
  };
}

/** Caddy's complete configuration for these hosts. */
export function buildCaddyConfig(hosts: CaddyHost[], opts: CaddyConfigOptions): Json {
  const routes = [...hosts].sort(compareHosts).map((h) => caddyRoute(h, opts.cookieSecret));
  // Anything else (cloudflared only sends the hostnames it routes here).
  routes.push({ handle: [{ handler: 'static_response', status_code: 404, body: 'Not found' }] });
  return {
    admin: {
      listen: opts.adminListen,
      // Burrow sends the whole configuration at startup: nothing to keep on disk.
      config: { persist: false },
    },
    logging: {
      logs: { default: { level: 'INFO', encoder: { format: 'json' } } },
    },
    apps: {
      http: {
        servers: {
          burrow: {
            listen: [opts.listen],
            // Public TLS is Cloudflare's job; cloudflared talks plain HTTP to Caddy.
            automatic_https: { disable: true },
            // Only cloudflared (same container) connects: trust its X-Forwarded-For
            // and Cf-Connecting-Ip, so backends and `ip_hash` see the visitor IP.
            trusted_proxies: { source: 'static', ranges: ['127.0.0.1/32', '::1/128'] },
            trusted_proxies_unix: true,
            client_ip_headers: ['Cf-Connecting-Ip', 'X-Forwarded-For'],
            routes,
          },
        },
      },
    },
  };
}
