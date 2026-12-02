import { DEFAULT_LOAD_BALANCING } from '@burrow/shared';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { parseAdminAddress, parseHealthyMetric } from '../src/caddy/admin.js';
import type { CaddyHost } from '../src/services/caddy-config.js';
import { CaddyService, parseCaddyLine } from '../src/services/caddy.js';
import { LogBuffer } from '../src/services/log-buffer.js';
import { CADDY_BIN, waitFor } from './helpers.js';

describe('Caddy helpers', () => {
  it('parses JSON log lines and hides the chatty ones', () => {
    const line = parseCaddyLine(
      '{"level":"info","ts":1796213951.5,"logger":"http.handlers.reverse_proxy.health_checker.active","msg":"HTTP request failed","host":"10.0.0.1:80","error":"connection refused"}',
    );
    expect(line).toMatchObject({
      time: new Date(1796213951500).toISOString(),
      level: 'info',
      message:
        'http.handlers.reverse_proxy.health_checker.active: HTTP request failed host=10.0.0.1:80 error=connection refused',
      hidden: true,
      fields: { msg: 'HTTP request failed', host: '10.0.0.1:80' },
    });
    expect(parseCaddyLine('{"level":"error","ts":1,"msg":"boom"}')).toMatchObject({
      level: 'error',
      message: 'boom',
      hidden: false,
    });
    expect(parseCaddyLine('plain text')).toMatchObject({ level: 'info', message: 'plain text' });
  });

  it('reads the healthy gauge and admin addresses', () => {
    const metrics = [
      '# HELP caddy_reverse_proxy_upstreams_healthy Health status of reverse proxy upstreams.',
      '# TYPE caddy_reverse_proxy_upstreams_healthy gauge',
      'caddy_reverse_proxy_upstreams_healthy{upstream="10.0.0.1:80"} 1',
      'caddy_reverse_proxy_upstreams_healthy{upstream="10.0.0.2:80"} 0',
    ].join('\n');
    expect(parseHealthyMetric(metrics)).toEqual(
      new Map([
        ['10.0.0.1:80', true],
        ['10.0.0.2:80', false],
      ]),
    );
    expect(parseAdminAddress('unix//tmp/b/admin.sock|0600')).toEqual({
      socketPath: '/tmp/b/admin.sock',
    });
    expect(parseAdminAddress('127.0.0.1:2019')).toEqual({ host: '127.0.0.1', port: 2019 });
  });

  it('stays off without a binary', async () => {
    const caddy = new CaddyService({
      binaryPath: '',
      runtimeDir: join(tmpdir(), 'burrow-caddy-none'),
      cookieSecret: 's',
      logs: new LogBuffer(10),
      logger: pino({ level: 'silent' }),
    });
    expect(await caddy.init()).toBe(false);
    await caddy.apply([]); // no-op
    expect(await caddy.upstreamStates()).toBeNull();
  });
});

describe.skipIf(!CADDY_BIN)('Caddy process', () => {
  const services: CaddyService[] = [];
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(services.splice(0).map((s) => s.stop()));
    dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }));
  });

  function make() {
    // Short path: unix socket paths are limited to ~100 bytes.
    const dir = mkdtempSync('/tmp/bc-');
    dirs.push(dir);
    const logs = new LogBuffer(500);
    const caddy = new CaddyService({
      binaryPath: CADDY_BIN!,
      runtimeDir: join(dir, 'rt'),
      cookieSecret: 'secret',
      logs,
      logger: pino({ level: 'silent' }),
      overrides: { killTimeoutMs: 3_000 },
    });
    services.push(caddy);
    return { caddy, logs, dir };
  }

  const host = (path: string): CaddyHost => ({
    hostname: 'app.example.com',
    path,
    upstreams: [{ url: 'http://127.0.0.1:1', weight: 1 }],
    loadBalancing: DEFAULT_LOAD_BALANCING,
    noTlsVerify: false,
    httpHostHeader: '',
    originServerName: '',
  });

  it('starts on private sockets, applies a config and refuses an invalid one', async () => {
    const { caddy, logs, dir } = make();
    expect(await caddy.init()).toBe(true);
    await caddy.start([]);
    await waitFor(() => caddy.supervisor.status().state === 'running', 10_000);

    // Private directory and sockets: nobody else in the container can use them.
    expect(statSync(join(dir, 'rt')).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, 'rt', 'admin.sock')).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'rt', 'caddy.sock')).mode & 0o777).toBe(0o600);
    expect(logs.recent().some((l) => l.source === 'caddy')).toBe(true);

    await caddy.apply([host('^/api')]);
    expect(await caddy.upstreamStates()).toEqual(
      new Map([['127.0.0.1:1', { state: 'up', activeRequests: 0, fails: 0 }]]),
    );

    // Go regexps have no lookahead: Caddy refuses the whole document.
    await expect(caddy.apply([host('^/(?!admin)')])).rejects.toMatchObject({
      code: 'PROXY_CONFIG_REJECTED',
      statusCode: 422,
    });
    // The previous configuration is still served.
    expect((await caddy.upstreamStates())?.has('127.0.0.1:1')).toBe(true);
  });
});
