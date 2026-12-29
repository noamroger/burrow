import { DEFAULT_LOAD_BALANCING, type LbPolicy, type LoadBalancing } from '@burrow/shared';
import { describe, expect, it } from 'vitest';
import {
  buildCaddyConfig,
  dialAddress,
  LB_COOKIE_NAME,
  type CaddyConfigOptions,
  type CaddyHost,
} from '../src/services/caddy-config.js';

const OPTS: CaddyConfigOptions = {
  listen: 'unix//tmp/burrow/caddy.sock|0600',
  adminListen: 'unix//tmp/burrow/caddy-admin.sock|0600',
  cookieSecret: 'cookie-secret',
};

function host(overrides: Partial<CaddyHost> = {}): CaddyHost {
  return {
    hostname: 'app.example.com',
    path: '',
    upstreams: [{ url: 'http://10.10.30.11:80', weight: 1 }],
    loadBalancing: DEFAULT_LOAD_BALANCING,
    noTlsVerify: false,
    httpHostHeader: '',
    originServerName: '',
    ...overrides,
  };
}

const three = [
  { url: 'http://10.10.30.11:80', weight: 1 },
  { url: 'http://10.10.30.12:80', weight: 1 },
  { url: 'http://10.10.30.13:80', weight: 1 },
];

function lb(policy: LbPolicy, healthCheck: Partial<LoadBalancing['healthCheck']> = {}) {
  return { policy, healthCheck: { ...DEFAULT_LOAD_BALANCING.healthCheck, ...healthCheck } };
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function server(config: Json): Json {
  return config.apps.http.servers.burrow;
}

/** The reverse_proxy handler of the only host. */
function handlerOf(h: CaddyHost): Json {
  const routes = server(buildCaddyConfig([h], OPTS)).routes;
  return routes[0].handle[0];
}

describe('Caddy configuration', () => {
  it('sets up the admin API, the listener and the trusted proxy headers', () => {
    const config = buildCaddyConfig([], OPTS);
    expect(config.admin).toEqual({
      listen: 'unix//tmp/burrow/caddy-admin.sock|0600',
      config: { persist: false },
    });
    expect(server(config)).toMatchObject({
      listen: ['unix//tmp/burrow/caddy.sock|0600'],
      automatic_https: { disable: true },
      trusted_proxies: { source: 'static', ranges: ['127.0.0.1/32', '::1/128'] },
      trusted_proxies_unix: true,
      client_ip_headers: ['Cf-Connecting-Ip', 'X-Forwarded-For'],
    });
    // Only the final 404.
    expect(server(config).routes).toEqual([
      { handle: [{ handler: 'static_response', status_code: 404, body: 'Not found' }] },
    ]);
  });

  it('routes a single-backend host like cloudflared did: no retries, no checks', () => {
    const routes = server(buildCaddyConfig([host()], OPTS)).routes;
    expect(routes[0]).toEqual({
      match: [{ host: ['app.example.com'] }],
      handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: '10.10.30.11:80' }] }],
      terminal: true,
    });
  });

  it('spreads a multi-backend host with retries and passive checks', () => {
    expect(handlerOf(host({ upstreams: three }))).toEqual({
      handler: 'reverse_proxy',
      upstreams: [
        { dial: '10.10.30.11:80' },
        { dial: '10.10.30.12:80' },
        { dial: '10.10.30.13:80' },
      ],
      load_balancing: { selection_policy: { policy: 'round_robin' }, try_duration: '5s' },
      health_checks: { passive: { fail_duration: '30s' } },
    });
  });

  describe('policies', () => {
    const policyOf = (h: CaddyHost) => handlerOf(h).load_balancing.selection_policy;

    it('round_robin', () => {
      expect(policyOf(host({ upstreams: three, loadBalancing: lb('round_robin') }))).toEqual({
        policy: 'round_robin',
      });
    });

    it('round_robin with weights becomes weighted_round_robin', () => {
      const weighted = three.map((u, i) => ({ ...u, weight: i + 1 }));
      expect(policyOf(host({ upstreams: weighted, loadBalancing: lb('round_robin') }))).toEqual({
        policy: 'weighted_round_robin',
        weights: [1, 2, 3],
      });
    });

    it('first (failover)', () => {
      expect(policyOf(host({ upstreams: three, loadBalancing: lb('first') }))).toEqual({
        policy: 'first',
      });
    });

    it('least_conn ignores weights', () => {
      const weighted = three.map((u, i) => ({ ...u, weight: i + 1 }));
      expect(policyOf(host({ upstreams: weighted, loadBalancing: lb('least_conn') }))).toEqual({
        policy: 'least_conn',
      });
    });

    it('ip_hash hashes the visitor IP, not cloudflared', () => {
      expect(policyOf(host({ upstreams: three, loadBalancing: lb('ip_hash') }))).toEqual({
        policy: 'client_ip_hash',
      });
    });

    it('cookie (sticky sessions)', () => {
      expect(policyOf(host({ upstreams: three, loadBalancing: lb('cookie') }))).toEqual({
        policy: 'cookie',
        name: LB_COOKIE_NAME,
        secret: 'cookie-secret',
      });
    });
  });

  describe('health checks', () => {
    it('adds an active check with the public Host header', () => {
      const h = host({
        upstreams: three,
        loadBalancing: lb('first', { enabled: true, path: '/healthz', expectStatus: 204 }),
      });
      expect(handlerOf(h).health_checks).toEqual({
        active: {
          uri: '/healthz',
          interval: '5s',
          timeout: '2s',
          expect_status: 204,
          headers: { Host: ['app.example.com'] },
        },
        passive: { fail_duration: '30s' },
      });
    });

    it('leaves the status open (any 2xx) without expectStatus', () => {
      const h = host({ loadBalancing: lb('round_robin', { enabled: true }) });
      expect(handlerOf(h).health_checks.active).not.toHaveProperty('expect_status');
      // A single backend: no passive check, nothing else changes.
      expect(handlerOf(h).health_checks).not.toHaveProperty('passive');
      expect(handlerOf(h)).not.toHaveProperty('load_balancing');
    });

    it('has no active check when disabled', () => {
      const h = host({ upstreams: three, loadBalancing: lb('round_robin', { enabled: false }) });
      expect(handlerOf(h).health_checks).toEqual({ passive: { fail_duration: '30s' } });
    });

    it('uses the Host override for the checks too', () => {
      const h = host({ httpHostHeader: 'nas.lan', loadBalancing: lb('first', { enabled: true }) });
      expect(handlerOf(h).health_checks.active.headers).toEqual({ Host: ['nas.lan'] });
    });
  });

  describe('origin options', () => {
    it('https backends with TLS skip verify and a server name', () => {
      const h = host({
        upstreams: [
          { url: 'https://10.10.30.21:8006', weight: 1 },
          { url: 'https://10.10.30.22:8006', weight: 1 },
        ],
        noTlsVerify: true,
        originServerName: 'pve.lan',
      });
      expect(handlerOf(h).transport).toEqual({
        protocol: 'http',
        tls: { insecure_skip_verify: true, server_name: 'pve.lan' },
      });
    });

    it('https backends verify certificates by default', () => {
      const h = host({ upstreams: [{ url: 'https://nas.lan', weight: 1 }] });
      expect(handlerOf(h).transport).toEqual({ protocol: 'http', tls: {} });
      expect(handlerOf(h).upstreams).toEqual([{ dial: 'nas.lan:443' }]);
    });

    it('ignores TLS skip verify for http backends', () => {
      expect(handlerOf(host({ noTlsVerify: true }))).not.toHaveProperty('transport');
    });

    it('keeps the public Host header for https backends', () => {
      const h = host({ upstreams: [{ url: 'https://nas.lan:8443', weight: 1 }] });
      expect(handlerOf(h).headers).toEqual({
        request: { set: { Host: ['{http.request.hostport}'] } },
      });
    });

    it('prefers the Host override for https backends', () => {
      const h = host({
        upstreams: [{ url: 'https://nas.lan:8443', weight: 1 }],
        httpHostHeader: 'nas.lan',
      });
      expect(handlerOf(h).headers).toEqual({ request: { set: { Host: ['nas.lan'] } } });
    });

    it('leaves the headers of http backends alone without an override', () => {
      expect(handlerOf(host())).not.toHaveProperty('headers');
    });

    it('replaces the Host header when asked', () => {
      expect(handlerOf(host({ httpHostHeader: 'nas.lan' })).headers).toEqual({
        request: { set: { Host: ['nas.lan'] } },
      });
    });
  });

  it('orders routes like the ingress: hostname, longest path first, wildcards last', () => {
    const routes = server(
      buildCaddyConfig(
        [
          host({ hostname: '*.example.com' }),
          host({ hostname: 'b.example.com' }),
          host({ hostname: 'a.example.com' }),
          host({ hostname: 'a.example.com', path: '^/api' }),
          host({ hostname: 'a.example.com', path: '^/api/v2' }),
        ],
        OPTS,
      ),
    ).routes;
    expect(routes.slice(0, -1).map((r: Json) => r.match[0])).toEqual([
      { host: ['a.example.com'], path_regexp: { pattern: '^/api/v2' } },
      { host: ['a.example.com'], path_regexp: { pattern: '^/api' } },
      { host: ['a.example.com'] },
      { host: ['b.example.com'] },
      { host: ['*.example.com'] },
    ]);
  });

  it('turns backend URLs into dial addresses', () => {
    expect(dialAddress('http://10.0.0.5:8080/')).toBe('10.0.0.5:8080');
    expect(dialAddress('http://web')).toBe('web:80');
    expect(dialAddress('https://pve.lan')).toBe('pve.lan:443');
    expect(dialAddress('http://[fd00::5]:3000')).toBe('[fd00::5]:3000');
  });
});
