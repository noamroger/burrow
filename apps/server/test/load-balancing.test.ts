import type { ProxyHost } from '@burrow/shared';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findMigrationsFolder } from '../src/db/client.js';
import { resolveBackends } from '../src/services/upstreams.js';
import {
  apiFor,
  CADDY_BIN,
  createTestApp,
  setupConfigured,
  startCaddy,
  waitFor,
  type TestApp,
} from './helpers.js';

let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(async () => {
  await t.close();
});

describe('migration to several backends per host', () => {
  it('gives every existing host one backend: its service', () => {
    const dir = mkdtempSync(join(tmpdir(), 'burrow-mig-'));
    try {
      const folder = join(dir, 'drizzle');
      cpSync(findMigrationsFolder(), folder, { recursive: true });
      const journalPath = join(folder, 'meta', '_journal.json');
      const journal = JSON.parse(readFileSync(journalPath, 'utf8'));
      const full = structuredClone(journal);
      journal.entries = journal.entries.filter(
        (e: { tag: string }) => e.tag < '0014_load_balancing',
      );
      writeFileSync(journalPath, JSON.stringify(journal));

      const sqlite = new Database(join(dir, 'burrow.db'));
      const db = drizzle(sqlite);
      migrate(db, { migrationsFolder: folder });
      sqlite
        .prepare(
          `INSERT INTO proxy_hosts (subdomain, zone_id, hostname, service, no_tls_verify)
           VALUES ('app', 'z', 'app.example.com', 'https://10.0.0.5:8443', 1),
                  ('ssh', 'z', 'ssh.example.com', 'ssh://10.0.0.6:22', 0)`,
        )
        .run();

      writeFileSync(journalPath, JSON.stringify(full));
      migrate(db, { migrationsFolder: folder });

      const rows = sqlite
        .prepare('SELECT service, upstreams, load_balancing FROM proxy_hosts ORDER BY id')
        .all() as Array<{ service: string; upstreams: string; load_balancing: string }>;
      expect(rows.map((r) => JSON.parse(r.upstreams))).toEqual([
        [{ url: 'https://10.0.0.5:8443', weight: 1 }],
        [{ url: 'ssh://10.0.0.6:22', weight: 1 }],
      ]);
      expect(JSON.parse(rows[0]!.load_balancing)).toEqual({
        policy: 'round_robin',
        healthCheck: {
          enabled: false,
          path: '/',
          interval: '5s',
          timeout: '2s',
          expectStatus: null,
        },
      });
      sqlite.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('resolveBackends', () => {
  const lb = {
    policy: 'first' as const,
    healthCheck: { enabled: true, path: '/', interval: '5s', timeout: '2s', expectStatus: null },
  };
  const current = {
    service: 'http://a:80',
    upstreams: [
      { url: 'http://a:80', weight: 1 },
      { url: 'http://b:80', weight: 2 },
    ],
    loadBalancing: lb,
  };

  it('uses the service as the only backend when no list is given', () => {
    expect(resolveBackends({ service: 'http://x:1' })).toMatchObject({
      service: 'http://x:1',
      upstreams: [{ url: 'http://x:1', weight: 1 }],
      loadBalancing: { policy: 'round_robin' },
    });
  });

  it('keeps the current backends and settings when only the same service is sent', () => {
    expect(resolveBackends({ service: 'http://a:80/' }, current)).toEqual(current);
  });

  it('replaces the backends when the service changes', () => {
    expect(resolveBackends({ service: 'http://c:80' }, current)).toEqual({
      service: 'http://c:80',
      upstreams: [{ url: 'http://c:80', weight: 1 }],
      loadBalancing: lb,
    });
  });

  it('takes the service from the first backend of the list', () => {
    const r = resolveBackends({
      upstreams: [
        { url: 'http://b:80', weight: 3 },
        { url: 'http://a:80', weight: 1 },
      ],
    });
    expect(r.service).toBe('http://b:80');
    expect(r.upstreams).toHaveLength(2);
  });
});

describe('hosts with several backends, without Caddy', () => {
  it('refuses several backends and health checks, with the reason', async () => {
    const s = await setupConfigured(t);
    const api = apiFor(t, s);
    const res = await api('POST', '/api/hosts', {
      subdomain: 'web',
      zoneId: s.zoneId,
      upstreams: [{ url: 'http://a:80' }, { url: 'http://b:80' }],
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('Caddy is not available'),
    });
    const check = await api('POST', '/api/hosts', {
      subdomain: 'web',
      zoneId: s.zoneId,
      service: 'http://a:80',
      loadBalancing: { healthCheck: { enabled: true } },
    });
    expect(check.statusCode).toBe(400);
    // A single backend without health check is the classic host.
    const plain = await api('POST', '/api/hosts', {
      subdomain: 'web',
      zoneId: s.zoneId,
      service: 'http://a:80',
      loadBalancing: { policy: 'first' },
    });
    expect(plain.statusCode).toBe(201);

    const status = await api('GET', `/api/hosts/${plain.json<ProxyHost>().id}/upstreams`);
    expect(status.json()).toEqual({
      mode: 'direct',
      available: false,
      upstreams: [
        { url: 'http://a:80', address: 'a:80', state: 'unknown', activeRequests: 0, fails: 0 },
      ],
    });
  });
});

describe.skipIf(!CADDY_BIN)('hosts with several backends', () => {
  beforeEach(async () => {
    await t.close();
    t = await createTestApp({ caddy: true });
    await startCaddy(t);
  });

  it('creates, reads and updates a load-balanced host', async () => {
    const s = await setupConfigured(t);
    const api = apiFor(t, s);
    const created = await api('POST', '/api/hosts', {
      subdomain: 'web',
      zoneId: s.zoneId,
      upstreams: [
        { url: 'http://10.10.30.11:80', weight: 2 },
        { url: 'http://10.10.30.12:80' },
        { url: 'http://10.10.30.13:80' },
      ],
      loadBalancing: {
        policy: 'least_conn',
        healthCheck: { enabled: true, path: '/health', expectStatus: 200 },
      },
    });
    expect(created.statusCode).toBe(201);
    const host = created.json<ProxyHost>();
    expect(host).toMatchObject({
      service: 'http://10.10.30.11:80',
      upstreams: [
        { url: 'http://10.10.30.11:80', weight: 2 },
        { url: 'http://10.10.30.12:80', weight: 1 },
        { url: 'http://10.10.30.13:80', weight: 1 },
      ],
      loadBalancing: {
        policy: 'least_conn',
        healthCheck: {
          enabled: true,
          path: '/health',
          interval: '5s',
          timeout: '2s',
          expectStatus: 200,
        },
      },
    });

    // A client that only knows `service` keeps the backends when it sends the same one.
    const kept = await api('PUT', `/api/hosts/${host.id}`, {
      subdomain: 'web',
      zoneId: s.zoneId,
      service: 'http://10.10.30.11:80',
    });
    expect(kept.statusCode).toBe(200);
    expect(kept.json<ProxyHost>().upstreams).toHaveLength(3);
    expect(kept.json<ProxyHost>().loadBalancing.policy).toBe('least_conn');
  });

  it('rejects mixed protocols, duplicates, paths and a service that is not the first backend', async () => {
    const s = await setupConfigured(t);
    const api = apiFor(t, s);
    const post = (body: object) =>
      api('POST', '/api/hosts', { subdomain: 'web', zoneId: s.zoneId, ...body });

    const mixed = await post({
      upstreams: [{ url: 'http://a:80' }, { url: 'https://b:443' }],
    });
    expect(mixed.statusCode).toBe(400);
    expect(mixed.body).toContain('same protocol');

    const dup = await post({ upstreams: [{ url: 'http://a:80' }, { url: 'http://A:80/' }] });
    expect(dup.statusCode).toBe(400);
    expect(dup.body).toContain('already in the list');

    const withPath = await post({ upstreams: [{ url: 'http://a:80/app' }] });
    expect(withPath.statusCode).toBe(400);

    const notFirst = await post({
      service: 'http://b:80',
      upstreams: [{ url: 'http://a:80' }, { url: 'http://b:80' }],
    });
    expect(notFirst.statusCode).toBe(400);
    expect(notFirst.body).toContain('first backend');

    const sshCheck = await post({
      service: 'ssh://10.0.0.6:22',
      loadBalancing: { healthCheck: { enabled: true } },
    });
    expect(sshCheck.statusCode).toBe(400);

    const slowTimeout = await post({
      service: 'http://a:80',
      loadBalancing: { healthCheck: { enabled: true, interval: '2s', timeout: '5s' } },
    });
    expect(slowTimeout.statusCode).toBe(400);
    expect(slowTimeout.body).toContain('shorter than the interval');
  });

  it('points the ingress of HTTP hosts at Caddy and keeps the others direct', async () => {
    const s = await setupConfigured(t);
    const api = apiFor(t, s);
    const created = await api('POST', '/api/hosts', {
      subdomain: 'pve',
      zoneId: s.zoneId,
      upstreams: [{ url: 'https://10.10.30.21:8006' }, { url: 'https://10.10.30.22:8006' }],
      options: { noTLSVerify: true, httpHostHeader: 'pve.lan' },
    });
    expect(created.statusCode).toBe(201);
    const ssh = await api('POST', '/api/hosts', {
      subdomain: 'ssh',
      zoneId: s.zoneId,
      service: 'ssh://10.0.0.6:22',
    });
    expect(ssh.statusCode).toBe(201);

    const live = t.mock.state.tunnels.find((x) => !x.deleted_at)!.config!.ingress!;
    expect(live).toEqual([
      // Origin options are Caddy's job now; cloudflared keeps the public Host.
      { hostname: 'pve.example.com', service: t.ctx.caddy.originService },
      { hostname: 'ssh.example.com', service: 'ssh://10.0.0.6:22' },
      { service: 'http_status:404' },
    ]);
    const hosts = (await api('GET', '/api/hosts')).json().hosts as ProxyHost[];
    expect(hosts.map((h) => h.proxy)).toEqual([
      { mode: 'caddy', reason: null },
      { mode: 'direct', reason: expect.stringContaining('Only http:// and https://') },
    ]);
    expect(t.ctx.caddy.originService).toMatch(/^unix:\/tmp\/bc-.+\/caddy\.sock$/);

    // Cloudflare matches Burrow: no drift.
    const report = (await api('POST', '/api/drift/check')).json();
    expect(report.items).toEqual([]);
  });

  it('routes hosts of a tunnel whose connector runs elsewhere directly', async () => {
    const s = await setupConfigured(t);
    const api = apiFor(t, s);
    const host = await api('POST', '/api/hosts', {
      subdomain: 'app',
      zoneId: s.zoneId,
      service: 'http://10.0.0.5:8080',
    });
    const tunnelId = host.json<ProxyHost>().tunnelId!;
    const rule = () =>
      t.mock.state.tunnels
        .find((x) => !x.deleted_at)!
        .config!.ingress!.find((r) => r.hostname === 'app.example.com')!;
    expect(rule().service).toBe(t.ctx.caddy.originService);

    expect(
      (await api('PATCH', `/api/tunnels/${tunnelId}`, { runConnector: false })).statusCode,
    ).toBe(200);
    await waitFor(() => rule().service === 'http://10.0.0.5:8080');

    // Several backends are refused there, with the reason.
    const multi = await api('PUT', `/api/hosts/${host.json<ProxyHost>().id}`, {
      subdomain: 'app',
      zoneId: s.zoneId,
      upstreams: [{ url: 'http://10.0.0.5:8080' }, { url: 'http://10.0.0.6:8080' }],
    });
    expect(multi.statusCode).toBe(400);
    expect(multi.json().error.message).toContain('runs outside Burrow');
  });

  it('saves nothing when Caddy refuses the configuration', async () => {
    const s = await setupConfigured(t);
    const api = apiFor(t, s);
    // Go regexps (Caddy, cloudflared) have no lookahead.
    const bad = await api('POST', '/api/hosts', {
      subdomain: 'web',
      zoneId: s.zoneId,
      path: '^/(?!admin)',
      upstreams: [{ url: 'http://a:80' }, { url: 'http://b:80' }],
    });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().error).toMatchObject({
      code: 'PROXY_CONFIG_REJECTED',
      message: expect.stringContaining('Caddy refused the configuration'),
    });
    expect((await api('GET', '/api/hosts')).json().hosts).toEqual([]);

    const ok = await api('POST', '/api/hosts', {
      subdomain: 'web',
      zoneId: s.zoneId,
      upstreams: [{ url: 'http://a:80' }, { url: 'http://b:80' }],
    });
    expect(ok.statusCode).toBe(201);
    const id = ok.json<ProxyHost>().id;
    const badUpdate = await api('PUT', `/api/hosts/${id}`, {
      subdomain: 'web',
      zoneId: s.zoneId,
      path: '^/(?!admin)',
      upstreams: [{ url: 'http://c:80' }, { url: 'http://d:80' }],
    });
    expect(badUpdate.statusCode).toBe(422);
    expect((await api('GET', `/api/hosts/${id}`)).json<ProxyHost>()).toMatchObject({
      path: '',
      service: 'http://a:80',
    });
  });

  it('exports the backends and imports them back', async () => {
    const s = await setupConfigured(t);
    const api = apiFor(t, s);
    await api('POST', '/api/hosts', {
      subdomain: 'web',
      zoneId: s.zoneId,
      upstreams: [{ url: 'http://a:80' }, { url: 'http://b:80' }],
      loadBalancing: { policy: 'first' },
    });
    const doc = (await api('GET', '/api/config/export')).json();
    expect(doc.hosts[0]).toMatchObject({
      service: 'http://a:80',
      upstreams: [
        { url: 'http://a:80', weight: 1 },
        { url: 'http://b:80', weight: 1 },
      ],
      loadBalancing: { policy: 'first' },
    });
    const same = (await api('POST', '/api/config/import', { config: doc })).json();
    expect(same.hosts).toMatchObject({ unchanged: ['web.example.com'] });
  });
});
