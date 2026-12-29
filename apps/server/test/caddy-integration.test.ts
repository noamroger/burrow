/**
 * End to end through a real Caddy: Burrow configures it, requests go in
 * through the unix socket cloudflared uses, and fake backends answer.
 * Skipped when no Caddy binary is available (see CADDY_BIN in helpers).
 */
import type { ProxyHost, UpstreamStatusList } from '@burrow/shared';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request, type IncomingMessage, type Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  apiFor,
  CADDY_BIN,
  createTestApp,
  setupConfigured,
  startCaddy,
  waitFor,
  type TestApp,
} from './helpers.js';

/** A backend that says who it is and what it received; echoes upgraded connections. */
class Backend {
  server: Server | null = null;
  port = 0;
  private sockets = new Set<Socket>();

  constructor(readonly name: string) {}

  async start(port = 0): Promise<this> {
    const server = createServer((req, res) => {
      if (req.url === '/health') return res.end('ok');
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          backend: this.name,
          host: req.headers.host,
          xff: req.headers['x-forwarded-for'] ?? null,
          xfh: req.headers['x-forwarded-host'] ?? null,
        }),
      );
    });
    server.on('connection', (s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });
    server.on('upgrade', (req, socket) => {
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
      );
      socket.on('data', (d) => socket.write(d)); // echo
    });
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
    return this;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }
}

let t: TestApp;
let backends: Backend[] = [];

beforeEach(async () => {
  if (!CADDY_BIN) return;
  t = await createTestApp({ caddy: true });
  await startCaddy(t);
});
afterEach(async () => {
  await Promise.all(backends.map((b) => b.stop()));
  backends = [];
  if (t) await t.close();
});

/** A throwaway self-signed certificate. */
function selfSignedCert(): { key: Buffer; cert: Buffer } {
  const dir = mkdtempSync(join(tmpdir(), 'burrow-cert-'));
  try {
    const key = join(dir, 'key.pem');
    const cert = join(dir, 'cert.pem');
    execFileSync(
      'openssl',
      // prettier-ignore
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
        '-subj', '/CN=backend.test', '-keyout', key, '-out', cert],
      { stdio: 'ignore' },
    );
    return { key: readFileSync(key), cert: readFileSync(cert) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A visitor's request, as cloudflared forwards it to Caddy's socket. */
function visit(
  hostname: string,
  headers: Record<string, string> = {},
): Promise<{
  status: number;
  body: Record<string, string | null>;
  setCookie: string[];
}> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: t.ctx.caddy.originService.replace(/^unix:/, ''),
        path: '/',
        headers: {
          host: hostname,
          'x-forwarded-for': '203.0.113.7',
          'cf-connecting-ip': '203.0.113.7',
          ...headers,
        },
        agent: false,
      },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          let body: Record<string, string | null> = {};
          try {
            body = JSON.parse(text);
          } catch {
            body = { text };
          }
          resolve({
            status: res.statusCode ?? 0,
            body,
            setCookie: res.headers['set-cookie'] ?? [],
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function visits(hostname: string, n: number, headers: Record<string, string> = {}) {
  const out: Array<Awaited<ReturnType<typeof visit>>> = [];
  for (let i = 0; i < n; i++) out.push(await visit(hostname, headers));
  return out;
}

async function startBackends(n: number): Promise<Backend[]> {
  backends = await Promise.all(
    Array.from({ length: n }, (_, i) => new Backend(`b${i + 1}`).start()),
  );
  return backends;
}

describe.skipIf(!CADDY_BIN)('load balancing through a real Caddy', () => {
  it('spreads requests over 3 backends and keeps the Host header', async () => {
    const s = await setupConfigured(t);
    const api = apiFor(t, s);
    const [b1, b2, b3] = await startBackends(3);
    const res = await api('POST', '/api/hosts', {
      subdomain: 'web',
      zoneId: s.zoneId,
      upstreams: [{ url: b1!.url }, { url: b2!.url }, { url: b3!.url }],
      loadBalancing: { policy: 'round_robin' },
    });
    expect(res.statusCode).toBe(201);
    // The uptime check that follows a creation goes through Caddy and takes a turn.
    const id = res.json<ProxyHost>().id;
    await waitFor(() => t.ctx.health.get(id).state !== 'unknown', 5_000);

    const answers = await visits('web.example.com', 9);
    expect(answers.every((a) => a.status === 200)).toBe(true);
    const served = ['b1', 'b2', 'b3'].map(
      (n) => answers.filter((a) => a.body.backend === n).length,
    );
    expect(served).toEqual([3, 3, 3]);
    // The public hostname reaches the backends, and so does the visitor IP.
    expect(answers[0]!.body).toMatchObject({ host: 'web.example.com' });
    expect(answers[0]!.body.xff).toContain('203.0.113.7');
  });

  it('weights, failover order, visitor IP hash and sticky cookies', async () => {
    const s = await setupConfigured(t);
    const api = apiFor(t, s);
    const [b1, b2, b3] = await startBackends(3);
    const create = (subdomain: string, policy: string, weights = [1, 1, 1]) =>
      api('POST', '/api/hosts', {
        subdomain,
        zoneId: s.zoneId,
        upstreams: [b1!, b2!, b3!].map((b, i) => ({ url: b.url, weight: weights[i] })),
        loadBalancing: { policy },
      });

    expect((await create('weighted', 'round_robin', [3, 1, 1])).statusCode).toBe(201);
    const weighted = await visits('weighted.example.com', 10);
    const count = (list: typeof weighted, name: string) =>
      list.filter((a) => a.body.backend === name).length;
    expect([count(weighted, 'b1'), count(weighted, 'b2'), count(weighted, 'b3')]).toEqual([
      6, 2, 2,
    ]);

    expect((await create('failover', 'first')).statusCode).toBe(201);
    expect(new Set((await visits('failover.example.com', 5)).map((a) => a.body.backend))).toEqual(
      new Set(['b1']),
    );

    expect((await create('sticky-ip', 'ip_hash')).statusCode).toBe(201);
    const sameVisitor = await visits('sticky-ip.example.com', 5, {
      'cf-connecting-ip': '198.51.100.20',
      'x-forwarded-for': '198.51.100.20',
    });
    expect(new Set(sameVisitor.map((a) => a.body.backend)).size).toBe(1);
    const manyVisitors = new Set<string | null>();
    for (let i = 1; i <= 30; i++) {
      const ip = `198.51.100.${i}`;
      const a = await visit('sticky-ip.example.com', {
        'cf-connecting-ip': ip,
        'x-forwarded-for': ip,
      });
      manyVisitors.add(a.body.backend ?? null);
    }
    expect(manyVisitors.size).toBeGreaterThan(1);

    expect((await create('sticky-cookie', 'cookie')).statusCode).toBe(201);
    const first = await visit('sticky-cookie.example.com');
    const cookie = first.setCookie.find((c) => c.startsWith('burrow_lb='))!.split(';')[0]!;
    const returning = await visits('sticky-cookie.example.com', 6, { cookie });
    expect(new Set(returning.map((a) => a.body.backend))).toEqual(new Set([first.body.backend]));
  });

  it('takes a stopped backend out within 15 s and brings it back when it restarts', async () => {
    const s = await setupConfigured(t);
    const api = apiFor(t, s);
    const [b1, b2, b3] = await startBackends(3);
    const created = await api('POST', '/api/hosts', {
      subdomain: 'web',
      zoneId: s.zoneId,
      upstreams: [{ url: b1!.url }, { url: b2!.url }, { url: b3!.url }],
      // Default interval (5s) and timeout (2s).
      loadBalancing: { policy: 'round_robin', healthCheck: { enabled: true, path: '/health' } },
    });
    expect(created.statusCode).toBe(201);
    const id = created.json<ProxyHost>().id;
    const status = async () =>
      (await api('GET', `/api/hosts/${id}/upstreams`)).json<UpstreamStatusList>();
    const stateOf = async (b: Backend) =>
      (await status()).upstreams.find((u) => u.url === b.url)!.state;

    await waitFor(async () => (await status()).upstreams.every((u) => u.state === 'up'), 10_000);
    expect((await status()).available).toBe(true);

    const port = b2!.port;
    await b2!.stop();
    const stoppedAt = Date.now();
    await waitFor(async () => (await stateOf(b2!)) === 'down', 15_000, 250);
    const detectedMs = Date.now() - stoppedAt;
    expect(detectedMs).toBeLessThan(15_000);

    // Every request still succeeds, none goes to the stopped backend.
    const during = await visits('web.example.com', 10);
    expect(during.every((a) => a.status === 200)).toBe(true);
    expect(during.some((a) => a.body.backend === 'b2')).toBe(false);

    // Back on the same port: green again, and gets traffic again.
    await b2!.start(port);
    const restartedAt = Date.now();
    await waitFor(async () => (await stateOf(b2!)) === 'up', 15_000, 250);
    expect(Date.now() - restartedAt).toBeLessThan(15_000);
    const after = await visits('web.example.com', 9);
    expect(after.filter((a) => a.body.backend === 'b2').length).toBeGreaterThan(0);

    // The uptime probe goes through Caddy: the host itself stayed up.
    expect((await api('POST', `/api/hosts/${id}/check`)).json()).toMatchObject({ state: 'up' });
  }, 60_000);

  it('fails over at once on connection errors, even without active checks', async () => {
    const s = await setupConfigured(t);
    const api = apiFor(t, s);
    const [b1, b2] = await startBackends(2);
    await api('POST', '/api/hosts', {
      subdomain: 'web',
      zoneId: s.zoneId,
      upstreams: [{ url: b1!.url }, { url: b2!.url }],
      loadBalancing: { policy: 'first' },
    });
    await b1!.stop();
    // The first request retries on b2 (try_duration), the next ones skip b1 (passive check).
    const answers = await visits('web.example.com', 4);
    expect(answers.map((a) => [a.status, a.body.backend])).toEqual([
      [200, 'b2'],
      [200, 'b2'],
      [200, 'b2'],
      [200, 'b2'],
    ]);
  });

  it('carries websocket upgrades through to the backend', async () => {
    const s = await setupConfigured(t);
    const api = apiFor(t, s);
    const [b1, b2] = await startBackends(2);
    await api('POST', '/api/hosts', {
      subdomain: 'ws',
      zoneId: s.zoneId,
      upstreams: [{ url: b1!.url }, { url: b2!.url }],
    });
    const socket = connect(t.ctx.caddy.originService.replace(/^unix:/, ''));
    const received: string[] = [];
    socket.on('data', (d) => received.push(d.toString()));
    await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
    socket.write(
      [
        'GET /socket HTTP/1.1',
        'Host: ws.example.com',
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Version: 13',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        '',
        '',
      ].join('\r\n'),
    );
    await waitFor(() => received.join('').includes('101 Switching Protocols'), 5_000);
    socket.write('ping-through-caddy');
    await waitFor(() => received.join('').includes('ping-through-caddy'), 5_000);
    socket.destroy();
  });

  it('sends the public Host to a self-signed https backend, also on websocket upgrades', async () => {
    const s = await setupConfigured(t);
    const api = apiFor(t, s);
    const upgradeHosts: Array<string | undefined> = [];
    const server = createHttpsServer(selfSignedCert(), (req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ host: req.headers.host }));
    });
    server.on('upgrade', (req: IncomingMessage, socket: Socket) => {
      upgradeHosts.push(req.headers.host);
      socket.end(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const created = await api('POST', '/api/hosts', {
        subdomain: 'secure',
        zoneId: s.zoneId,
        upstreams: [{ url: `https://127.0.0.1:${port}` }],
        options: { noTLSVerify: true },
      });
      expect(created.statusCode).toBe(201);

      const answer = await visit('secure.example.com');
      const upgradeStatus = await new Promise<number | undefined>((resolve, reject) => {
        const req = request({
          socketPath: t.ctx.caddy.originService.replace(/^unix:/, ''),
          path: '/socket',
          headers: {
            host: 'secure.example.com',
            connection: 'Upgrade',
            upgrade: 'websocket',
            'sec-websocket-version': '13',
            'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
          },
          agent: false,
        });
        req.on('upgrade', (res, socket) => {
          socket.destroy();
          resolve(res.statusCode);
        });
        req.on('response', (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        req.on('error', reject);
        req.end();
      });

      expect(answer.status).toBe(200);
      expect(upgradeStatus).toBe(101);
      expect({ request: answer.body.host, upgrade: upgradeHosts }).toEqual({
        request: 'secure.example.com',
        upgrade: ['secure.example.com'],
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
