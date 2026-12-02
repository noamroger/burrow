import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Logger } from 'pino';
import type { Config } from './config.js';
import { openDatabase, type Db } from './db/client.js';
import { SettingsRepository } from './db/settings.js';
import { errorMessage } from './lib/errors.js';
import { SecretBox } from './lib/secretbox.js';
import { ApiTokenService } from './services/api-tokens.js';
import { AuditService } from './services/audit.js';
import { AuthService } from './services/auth.js';
import { CaddyService } from './services/caddy.js';
import type { CaddyAdmin } from './caddy/admin.js';
import { TwoFactorService } from './services/two-factor.js';
import { UndoService } from './services/undo.js';
import { CloudflareService } from './services/cloudflare.js';
import { ConfigService } from './services/config-io.js';
import { BackupService } from './backup/service.js';
import { DockerClient, type DockerApi } from './docker/client.js';
import { defaultSelfHostname, DockerDiscoveryService } from './docker/discovery.js';
import { DriftService } from './services/drift.js';
import { HealthService } from './services/health.js';
import { HomepageService } from './services/homepage.js';
import { HostService } from './services/hosts.js';
import { LogBuffer } from './services/log-buffer.js';
import { MaintenanceService } from './services/maintenance.js';
import { MonitoringService } from './services/monitoring.js';
import { NotificationService } from './services/notifications.js';
import { TrafficService } from './services/traffic.js';
import { Reconciler } from './services/reconciler.js';
import type { SupervisorOptions } from './services/supervisor.js';
import { SupervisorPool } from './services/supervisors.js';
import { TunnelService } from './services/tunnel.js';
import { ZoneService } from './services/zones.js';
import type Database from 'better-sqlite3';

/** Everything the HTTP layer needs. Built once by {@link createContext}. */
export interface AppContext {
  config: Config;
  logger: Logger;
  version: string;
  startedAt: number;
  db: Db;
  sqlite: Database.Database;
  settings: SettingsRepository;
  auth: AuthService;
  twoFactor: TwoFactorService;
  apiTokens: ApiTokenService;
  audit: AuditService;
  cloudflare: CloudflareService;
  tunnels: TunnelService;
  logs: LogBuffer;
  supervisors: SupervisorPool;
  /** Local reverse proxy for load-balanced hosts. */
  caddy: CaddyService;
  reconciler: Reconciler;
  health: HealthService;
  hosts: HostService;
  zones: ZoneService;
  /** Configuration export / import . */
  configIo: ConfigService;
  drift: DriftService;
  backups: BackupService;
  docker: DockerDiscoveryService;
  maintenance: MaintenanceService;
  monitoring: MonitoringService;
  notifications: NotificationService;
  traffic: TrafficService;
  homepage: HomepageService;
  /** Undo of audited changes. */
  undo: UndoService;
  lifecycle: Lifecycle;
}

/** Test seams: everything here has a sensible production default. */
export interface ContextOverrides {
  fetch?: typeof fetch;
  cloudflareRetryBaseMs?: number;
  supervisor?: Partial<Pick<SupervisorOptions, 'env' | 'backoff' | 'killTimeoutMs'>>;
  /** Caddy admin API stand-in. */
  caddyAdmin?: CaddyAdmin;
  healthTimeoutMs?: number;
  /** Fake Docker API for discovery tests. */
  docker?: DockerApi;
  dockerSelfHostname?: string;
  /** Failed probes in a row before a host counts as down. */
  failuresBeforeDown?: number;
  /** Time a tunnel may stay disconnected before it is reported down. */
  tunnelGraceMs?: number;
  /** Where homepage icons are downloaded from (Dashboard Icons). */
  iconBaseUrl?: string;
}

/** Version from package.json (works from both `src/` and `dist/`). */
export function readVersion(): string {
  if (process.env.BURROW_VERSION) return process.env.BURROW_VERSION;
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(resolve(here, '../package.json'), 'utf8')) as {
      version?: string;
    };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** Open the database and wire every service together. Starts nothing. */
export function createContext(
  config: Config,
  logger: Logger,
  overrides: ContextOverrides = {},
): AppContext {
  const { db, sqlite } = openDatabase(join(config.dataDir, 'burrow.db'));
  const settings = new SettingsRepository(db);
  const box = SecretBox.load(config.dataDir, config.secret);
  const audit = new AuditService(db);
  const auth = new AuthService(db);
  const cloudflare = new CloudflareService({
    settings,
    box,
    apiBase: config.cloudflareApiBase,
    logger: logger.child({ component: 'cloudflare' }),
    fetch: overrides.fetch,
    retryBaseMs: overrides.cloudflareRetryBaseMs,
  });
  const tunnels = new TunnelService({
    db,
    settings,
    cloudflare,
    logger: logger.child({ component: 'tunnel' }),
  });
  const logs = new LogBuffer(2000);
  const supervisors = new SupervisorPool({
    binaryPath: config.cloudflaredPath,
    metricsAddress: config.cloudflaredMetrics,
    tunnels,
    knownSecrets: () => cloudflare.knownSecrets(),
    logs,
    logger: logger.child({ component: 'supervisor' }),
    overrides: overrides.supervisor,
  });
  const caddy = new CaddyService({
    binaryPath: config.caddyPath,
    runtimeDir: config.caddyRuntimeDir,
    cookieSecret: box.mac('caddy-lb-cookie', 'v1'),
    logs,
    logger: logger.child({ component: 'caddy' }),
    admin: overrides.caddyAdmin,
    overrides: overrides.supervisor,
  });
  const reconciler = new Reconciler({
    db,
    settings,
    cloudflare,
    tunnels,
    logger: logger.child({ component: 'reconciler' }),
    maintenanceOrigin: config.maintenanceOrigin,
    caddy,
  });
  const health = new HealthService(overrides.healthTimeoutMs ?? 5_000);
  const hosts = new HostService({
    db,
    caddy,
    reconciler,
    cloudflare,
    health,
    audit,
    tunnels,
    logger,
  });
  const zones = new ZoneService(db, cloudflare);
  const version = readVersion();
  const configIo = new ConfigService({
    db,
    cloudflare,
    tunnels,
    reconciler,
    logger: logger.child({ component: 'config' }),
    version,
  });

  const ctx = {
    config,
    logger,
    version,
    startedAt: Date.now(),
    db,
    sqlite,
    settings,
    auth,
    twoFactor: new TwoFactorService({ db, box }),
    apiTokens: new ApiTokenService(db, box),
    audit,
    cloudflare,
    tunnels,
    logs,
    supervisors,
    caddy,
    reconciler,
    health,
    hosts,
    zones,
    configIo,
    drift: new DriftService({
      db,
      settings,
      reconciler,
      logger: logger.child({ component: 'drift' }),
      intervalSeconds: config.reconcileIntervalSeconds,
    }),
    backups: new BackupService({
      sqlite,
      settings,
      box,
      localDir: config.backupDir,
      logger: logger.child({ component: 'backup' }),
      fetch: overrides.fetch,
    }),
    docker: new DockerDiscoveryService({
      db,
      settings,
      hosts,
      tunnels,
      client: overrides.docker ?? new DockerClient(config.dockerHost),
      endpoint: config.dockerHost,
      intervalSeconds: config.dockerScanIntervalSeconds,
      logger: logger.child({ component: 'docker' }),
      selfHostname: overrides.dockerSelfHostname ?? defaultSelfHostname(),
      isCloudflareConfigured: () => cloudflare.isConfigured(),
    }),
    maintenance: new MaintenanceService({
      db,
      settings,
      hosts,
      reconciler,
      cloudflare,
      audit,
      logger: logger.child({ component: 'maintenance' }),
      port: config.maintenancePort,
      listen: config.maintenanceListen,
      origin: config.maintenanceOrigin,
    }),
    monitoring: new MonitoringService({
      db,
      sqlite,
      health,
      logger: logger.child({ component: 'monitoring' }),
      retentionDays: config.monitoringRetentionDays,
      intervalSeconds: config.healthcheckIntervalSeconds,
      failuresBeforeDown: overrides.failuresBeforeDown,
    }),
    notifications: new NotificationService({
      db,
      box,
      logger: logger.child({ component: 'notifications' }),
      fetch: overrides.fetch,
      tunnelGraceMs: overrides.tunnelGraceMs,
      tunnelState: (id) => supervisors.status(id).state,
      tunnelName: (id) => tunnels.find(id)?.name,
    }),
    traffic: new TrafficService({
      db,
      cloudflare,
      logger: logger.child({ component: 'traffic' }),
    }),
    homepage: new HomepageService({
      db,
      settings,
      health,
      audit,
      logger: logger.child({ component: 'homepage' }),
      cacheDir: join(config.dataDir, 'icons'),
      fetch: overrides.fetch,
      iconBaseUrl: overrides.iconBaseUrl,
    }),
  } as Omit<AppContext, 'lifecycle' | 'undo'> as AppContext;
  ctx.undo = new UndoService({
    db,
    audit,
    hosts,
    maintenance: ctx.maintenance,
    zones,
    docker: ctx.docker,
    drift: ctx.drift,
    homepage: ctx.homepage,
    tunnels,
    reconciler,
    logger: logger.child({ component: 'undo' }),
  });
  ctx.lifecycle = new Lifecycle(ctx);
  return ctx;
}

/**
 * Background work: cloudflared, periodic reconciliation and health probes,
 * and what happens when the Cloudflare token is saved or removed.
 */
export class Lifecycle {
  private timers: NodeJS.Timeout[] = [];

  constructor(private readonly ctx: AppContext) {
    ctx.tunnels.on('changed', (row) => {
      // A new tunnel means a new run token: restart a running cloudflared.
      if (ctx.supervisors.status(row.id).state === 'running') {
        void ctx.supervisors.restartIfRunning(row.id);
      }
    });
    // Tunnels added, removed, or "run connector" toggled: match the processes.
    ctx.tunnels.on('listChanged', () => {
      void ctx.supervisors.sync();
    });
    // Notifications: tunnels, hosts, drift and backups.
    ctx.supervisors.on('state', (id, status) => ctx.notifications.onTunnelState(id, status));
    ctx.monitoring.on('down', (e) => void ctx.notifications.onHostDown(e));
    ctx.monitoring.on('up', (e) => void ctx.notifications.onHostUp(e));
    ctx.drift.on('detected', (report) => void ctx.notifications.onDrift(report));
    ctx.backups.on('failed', (run) => void ctx.notifications.onBackupFailed(run));
  }

  /** Called once after the HTTP server listens. Never throws. */
  async start(): Promise<void> {
    const { ctx } = this;
    await ctx.maintenance.start();
    // Caddy first: cloudflared sends load-balanced hosts to its socket.
    if (await ctx.caddy.init()) {
      // (The status field is named after cloudflared, the first supervised program.)
      ctx.logger.info({ version: ctx.caddy.supervisor.status().cloudflaredVersion }, 'Caddy found');
      await ctx.reconciler.applyProxy().catch((err: unknown) => {
        ctx.logger.error({ err: errorMessage(err) }, 'Caddy configuration failed');
      });
      await ctx.caddy.start();
    }
    const version = await ctx.supervisors.detectVersion();
    if (version) ctx.logger.info({ version }, 'cloudflared found');
    else
      ctx.logger.warn(
        { path: ctx.config.cloudflaredPath },
        'cloudflared binary not found or not runnable',
      );

    if (ctx.cloudflare.isConfigured()) {
      void this.boot();
    } else {
      await ctx.supervisors.disable();
    }

    if (ctx.config.reconcileIntervalSeconds > 0) {
      this.every(ctx.config.reconcileIntervalSeconds, () => this.checkDrift());
    }
    // Temporary hosts: remove the expired ones every 30 seconds.
    this.every(30, () => ctx.hosts.removeExpired());
    void ctx.hosts.removeExpired().catch(() => undefined);
    // Docker discovery (does nothing while turned off).
    this.every(ctx.config.dockerScanIntervalSeconds, () => ctx.docker.scan());
    void ctx.docker.scan();
    // Backups: check every 5 minutes whether one is due (the schedule is in hours).
    this.every(300, () => ctx.backups.runIfDue());
    // Uptime history: drop what is older than the retention, every hour.
    this.every(3600, async () => ctx.monitoring.prune());
    if (ctx.config.healthcheckIntervalSeconds > 0) {
      this.every(ctx.config.healthcheckIntervalSeconds, () => ctx.hosts.checkAll());
      void ctx.hosts.checkAll().catch(() => undefined);
    }
  }

  /** Stop timers and cloudflared (graceful shutdown). */
  async stop(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.ctx.notifications.stop();
    await this.ctx.supervisors.stopAll();
    await this.ctx.caddy.stop();
    await this.ctx.maintenance.stop();
  }

  /** Startup with a token: ensure the default tunnel, start the connectors, reconcile. */
  private async boot(): Promise<void> {
    try {
      await this.ctx.tunnels.ensureDefault();
    } catch (err) {
      this.ctx.logger.warn({ err: errorMessage(err) }, 'could not check the default tunnel');
    }
    await this.ctx.supervisors.enable();
    await this.checkDrift();
  }

  /**
   * After a token was saved: forget the tunnels of the previous account if it
   * changed, make sure the default tunnel exists, (re)start cloudflared, reconcile.
   */
  async onCloudflareConfigured(accountChanged = false): Promise<void> {
    if (accountChanged) {
      await this.ctx.supervisors.disable();
      this.ctx.tunnels.forgetAll();
    }
    await this.ctx.tunnels.ensureDefault();
    await this.ctx.supervisors.restartAll();
    void this.reconcile('token saved');
  }

  /** After the token was removed: stop cloudflared, nothing else to run. */
  async onCloudflareRemoved(): Promise<void> {
    await this.ctx.supervisors.disable();
  }

  /**
   * Scheduled check: compare Cloudflare with Burrow and alert on drift, or
   * repair it right away when auto-repair is on. Never throws.
   */
  async checkDrift(): Promise<void> {
    if (!this.ctx.cloudflare.isConfigured()) return;
    await this.ctx.drift.scheduled().catch((err: unknown) => {
      this.ctx.logger.warn({ err: errorMessage(err) }, 'drift check failed');
    });
  }

  /** Full reconciliation that only logs failures. */
  async reconcile(reason: string): Promise<void> {
    if (!this.ctx.cloudflare.isConfigured()) return;
    try {
      const { result } = await this.ctx.reconciler.sync();
      if (!result.ok) this.ctx.logger.warn({ reason }, 'reconciliation finished with errors');
    } catch (err) {
      this.ctx.logger.warn({ reason, err: errorMessage(err) }, 'reconciliation failed');
    }
  }

  private every(seconds: number, fn: () => Promise<unknown>): void {
    let running = false;
    const timer = setInterval(() => {
      if (running) return;
      running = true;
      fn()
        .catch(() => undefined)
        .finally(() => {
          running = false;
        });
    }, seconds * 1000);
    timer.unref();
    this.timers.push(timer);
  }
}
