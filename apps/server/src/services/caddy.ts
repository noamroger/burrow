/**
 * Burrow's local Caddy: a reverse proxy between cloudflared and the backends
 * of every HTTP host, so one public hostname can have several backends with
 * load balancing, failover and health checks.
 *
 * ```
 * cloudflared ──unix socket──► Caddy ──► backend 1, backend 2…
 * Burrow ──admin API (unix socket)──► Caddy
 * ```
 *
 * Both sockets live in a private directory of the container (mode 0700, the
 * sockets 0600), so nothing outside the container can reach Caddy, even with
 * `network_mode: host`.
 *
 * Burrow is the source of truth: every change rebuilds the complete JSON
 * configuration and sends it with `POST /load`. The same document is written
 * to a file that Caddy loads whenever the supervisor (re)starts it.
 */
import type { HealthState, LogLevel } from '@burrow/shared';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Logger } from 'pino';
import { CaddyAdminClient, CaddyAdminError, type CaddyAdmin } from '../caddy/admin.js';
import { AppError, errorMessage } from '../lib/errors.js';
import { Mutex } from '../lib/mutex.js';
import { buildCaddyConfig, type CaddyHost } from './caddy-config.js';
import type { ParsedLogLine } from './cloudflared-log.js';
import type { LogBuffer } from './log-buffer.js';
import { Supervisor, type SupervisedProgram, type SupervisorOptions } from './supervisor.js';

export interface CaddyServiceOptions {
  /** Path to the caddy binary. Empty: no Caddy, every host is routed directly. */
  binaryPath: string;
  /** Private directory for the sockets, the config file and Caddy's own data. */
  runtimeDir: string;
  /** Secret for the sticky-session cookie. */
  cookieSecret: string;
  logs: LogBuffer;
  logger: Logger;
  /** Test seams. */
  admin?: CaddyAdmin;
  overrides?: Partial<Pick<SupervisorOptions, 'env' | 'backoff' | 'killTimeoutMs'>>;
}

/** Live state of one backend address, as Caddy reports it. */
export interface UpstreamLiveState {
  state: HealthState;
  activeRequests: number;
  fails: number;
}

/** Health check log events newer than this override the (10 s) metric. */
const EVENT_TTL_MS = 12_000;

/** Active health check results that mark a backend down (Caddy v2.11 messages). */
const DOWN_MESSAGES = new Set([
  'HTTP request failed',
  'unexpected status code',
  'status code out of tolerances',
  'response body failed expectations',
  'failed to read response body',
]);

const LEVELS: Record<string, LogLevel> = {
  debug: 'debug',
  info: 'info',
  warn: 'warn',
  error: 'error',
  dpanic: 'fatal',
  panic: 'fatal',
  fatal: 'fatal',
};

/** Loggers too chatty for the log viewer (every check, every admin call). */
const HIDDEN_LOGGERS = ['http.handlers.reverse_proxy.health_checker', 'admin.api'];

/**
 * Parse one line of Caddy's JSON log output, e.g.
 * `{"level":"info","ts":1796213951.8,"logger":"http","msg":"…","host":"…"}`.
 */
export function parseCaddyLine(raw: string, now: () => Date = () => new Date()): ParsedLogLine {
  const line = raw.trim();
  let entry: Record<string, unknown>;
  try {
    entry = JSON.parse(line) as Record<string, unknown>;
    if (!entry || typeof entry !== 'object') throw new Error('not an object');
  } catch {
    return { time: now().toISOString(), level: 'info', message: line };
  }
  const { level, ts, logger, msg, ...fields } = entry;
  const date = typeof ts === 'number' ? new Date(ts * 1000) : now();
  const extra = Object.entries(fields)
    .filter(([, v]) => v !== null && typeof v !== 'object')
    .map(([k, v]) => `${k}=${String(v)}`)
    .join(' ');
  const loggerName = typeof logger === 'string' ? logger : '';
  return {
    time: Number.isNaN(date.getTime()) ? now().toISOString() : date.toISOString(),
    level: LEVELS[String(level)] ?? 'info',
    message: [loggerName ? `${loggerName}:` : '', String(msg ?? ''), extra]
      .filter(Boolean)
      .join(' '),
    hidden:
      HIDDEN_LOGGERS.some((h) => loggerName.startsWith(h)) &&
      (level === 'info' || level === 'debug'),
    fields: { ...fields, logger: loggerName, msg },
  };
}

export class CaddyService {
  readonly supervisor: Supervisor;
  private readonly admin: CaddyAdmin;
  private readonly mutex = new Mutex();
  private readonly configFile: string;
  private available = false;
  /** Last configuration sent (or written for the next start). */
  private current: Record<string, unknown>;
  private currentJson = '';
  /** Health check results seen in Caddy's log, by backend address. */
  private readonly events = new Map<string, { healthy: boolean; at: number }>();

  constructor(private readonly opts: CaddyServiceOptions) {
    this.configFile = join(opts.runtimeDir, 'caddy.json');
    this.admin = opts.admin ?? new CaddyAdminClient(this.adminAddress);
    this.current = this.build([]);
    this.supervisor = new Supervisor({
      binaryPath: opts.binaryPath || 'caddy',
      program: this.program(),
      logs: opts.logs,
      logger: opts.logger,
      ...opts.overrides,
    });
  }

  /** Caddy network address of the listener cloudflared connects to. */
  get listenAddress(): string {
    return `unix/${join(this.opts.runtimeDir, 'caddy.sock')}|0600`;
  }

  /** Caddy network address of the admin API. */
  get adminAddress(): string {
    return `unix/${join(this.opts.runtimeDir, 'admin.sock')}|0600`;
  }

  /** The ingress `service` that sends a host to Caddy. */
  get originService(): string {
    return `unix:${join(this.opts.runtimeDir, 'caddy.sock')}`;
  }

  /** True once the binary answered `caddy version`: hosts can go through Caddy. */
  isAvailable(): boolean {
    return this.available;
  }

  /** Detect the binary. Without it Burrow keeps routing every host directly. */
  async init(): Promise<boolean> {
    if (!this.opts.binaryPath) return false;
    const version = await this.supervisor.detectVersion();
    this.available = version !== null;
    if (!this.available) {
      this.opts.logger.warn(
        { binary: this.opts.binaryPath },
        'Caddy not found: hosts are published directly, without load balancing',
      );
    }
    return this.available;
  }

  /** Start Caddy with the hosts' configuration. */
  async start(hosts: CaddyHost[]): Promise<void> {
    if (!this.available) return;
    await this.apply(hosts);
    await this.supervisor.start();
  }

  async stop(): Promise<void> {
    await this.supervisor.stop();
  }

  /**
   * Make Caddy serve these hosts. Throws `PROXY_CONFIG_REJECTED` (422) when
   * Caddy refuses the configuration: the previous one stays in place, and the
   * caller must not save the change. When Caddy is not running, the file is
   * updated and loaded at the next start.
   */
  apply(hosts: CaddyHost[]): Promise<void> {
    return this.mutex.run(async () => {
      if (!this.available) return;
      const config = this.build(hosts);
      const json = JSON.stringify(config);
      if (json === this.currentJson) return;
      const running = this.supervisor.status().state === 'running';
      if (running) {
        try {
          await this.admin.load(config);
        } catch (err) {
          if (err instanceof CaddyAdminError && err.status !== undefined) {
            throw new AppError(
              'PROXY_CONFIG_REJECTED',
              `Caddy refused the configuration: ${err.message}`,
              422,
            );
          }
          // Not reachable (restarting): it loads the file when it comes back.
          this.opts.logger.warn({ err: errorMessage(err) }, 'Could not reach Caddy');
        }
      }
      this.current = config;
      this.currentJson = json;
      this.writeFile(json);
      this.events.clear();
    });
  }

  /**
   * Live state of the backends, by address (`host:port`). Null when Caddy
   * does not answer.
   */
  async upstreamStates(): Promise<Map<string, UpstreamLiveState> | null> {
    if (!this.available || this.supervisor.status().state !== 'running') return null;
    let upstreams;
    let healthy;
    try {
      [upstreams, healthy] = await Promise.all([this.admin.upstreams(), this.admin.healthy()]);
    } catch {
      return null;
    }
    const now = Date.now();
    const out = new Map<string, UpstreamLiveState>();
    for (const u of upstreams) {
      let up = healthy.get(u.address) ?? true;
      const event = this.events.get(u.address);
      if (event && now - event.at < EVENT_TTL_MS) up = event.healthy;
      // Passive check: a backend that just failed a request gets no traffic for a while.
      if (u.fails > 0) up = false;
      out.set(u.address, {
        state: up ? 'up' : 'down',
        activeRequests: u.num_requests,
        fails: u.fails,
      });
    }
    return out;
  }

  private build(hosts: CaddyHost[]): Record<string, unknown> {
    return buildCaddyConfig(hosts, {
      listen: this.listenAddress,
      adminListen: this.adminAddress,
      cookieSecret: this.opts.cookieSecret,
    });
  }

  private writeFile(json: string): void {
    mkdirSync(this.opts.runtimeDir, { recursive: true, mode: 0o700 });
    const tmp = `${this.configFile}.tmp`;
    writeFileSync(tmp, json, { mode: 0o600 });
    renameSync(tmp, this.configFile);
  }

  /** How the supervisor runs Caddy. */
  private program(): SupervisedProgram {
    return {
      name: 'caddy',
      prepare: async () => {
        this.writeFile(this.currentJson || JSON.stringify(this.current));
        this.events.clear();
        const dir = this.opts.runtimeDir;
        return {
          args: ['run', '--config', this.configFile],
          // Caddy keeps a little state (locks, autosave) under these directories.
          env: {
            XDG_DATA_HOME: join(dir, 'data'),
            XDG_CONFIG_HOME: join(dir, 'config'),
            HOME: dir,
          },
        };
      },
      parseLine: (raw) => parseCaddyLine(raw),
      isReady: (line) => line.fields?.msg === 'serving initial configuration',
      versionArgs: ['version'],
      parseVersion: (stdout) => /v?(\d+\.\d+\.\d+\S*)/.exec(stdout)?.[1] ?? null,
      onLine: (line) => this.onHealthLine(line),
    };
  }

  /** Track active health check results as soon as Caddy logs them. */
  private onHealthLine(line: ParsedLogLine): void {
    const f = line.fields;
    if (!f || typeof f.logger !== 'string' || !f.logger.includes('health_checker')) return;
    const address = typeof f.host === 'string' ? f.host : null;
    if (!address) return;
    if (f.msg === 'host is up') this.events.set(address, { healthy: true, at: Date.now() });
    else if (DOWN_MESSAGES.has(String(f.msg)))
      this.events.set(address, { healthy: false, at: Date.now() });
  }
}
