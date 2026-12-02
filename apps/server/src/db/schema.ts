/**
 * SQLite schema (Drizzle). After changing it, run `pnpm db:generate` to write
 * a new versioned migration into `apps/server/drizzle/` and commit it.
 *
 * Timestamps are ISO 8601 strings; booleans are stored as 0/1 integers.
 */
import type {
  AuditDetails,
  HostHome,
  LoadBalancing,
  MaintenancePage,
  NotificationEvent,
  Upstream,
} from '@burrow/shared';
import type { UndoSpec } from '../services/undo-spec.js';
import { sql } from 'drizzle-orm';
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

const timestamp = (name: string) =>
  text(name)
    .notNull()
    .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`);

/** Admin accounts (a single one in V1). */
export const users = sqliteTable('users', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  /** TOTP secret (base32), encrypted with the SecretBox. NULL = no authenticator app. */
  totpSecretEnc: text('totp_secret_enc'),
  /** Last TOTP time step accepted, so a code cannot be used twice. */
  totpLastStep: integer('totp_last_step'),
  /** SHA-256 hashes of the unused recovery codes. */
  recoveryCodes: text('recovery_codes', { mode: 'json' })
    .$type<string[]>()
    .notNull()
    .default(sql`'[]'`),
  createdAt: timestamp('created_at'),
});

/** WebAuthn credentials (passkeys and security keys) of the admin. */
export const passkeys = sqliteTable(
  'passkeys',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** Credential id, base64url. */
    credentialId: text('credential_id').notNull().unique(),
    /** COSE public key, base64url. */
    publicKey: text('public_key').notNull(),
    counter: integer('counter').notNull().default(0),
    transports: text('transports', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    /** Host name the passkey is bound to (WebAuthn RP ID), e.g. `burrow.example.com`. */
    rpId: text('rp_id').notNull(),
    backedUp: integer('backed_up', { mode: 'boolean' }).notNull().default(false),
    lastUsedAt: text('last_used_at'),
    createdAt: timestamp('created_at'),
  },
  (t) => [index('passkeys_user_idx').on(t.userId)],
);

/** Server-side sessions. `id` is the SHA-256 of the cookie value, never the value itself. */
export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    csrfToken: text('csrf_token').notNull(),
    expiresAt: text('expires_at').notNull(),
    createdAt: timestamp('created_at'),
  },
  (t) => [index('sessions_user_idx').on(t.userId)],
);

/** Personal API tokens for scripts. Only a keyed hash (HMAC-SHA256) of a token is stored. */
export const apiTokens = sqliteTable(
  'api_tokens',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** First characters of the token, for display. */
    hint: text('hint').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    lastUsedAt: text('last_used_at'),
    createdAt: timestamp('created_at'),
  },
  (t) => [index('api_tokens_user_idx').on(t.userId)],
);

/** Key/value settings. Values are JSON; secrets are encrypted before being stored. */
export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

/** Cloudflare zones the admin allowed Burrow to publish into. */
export const zones = sqliteTable('zones', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
});

/**
 * Tunnels Burrow manages: the one it created at setup, others created from the
 * UI, and existing tunnels imported from the account.
 */
export const tunnels = sqliteTable('tunnels', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  /** Cloudflare tunnel UUID. Changes if Burrow has to recreate a deleted tunnel. */
  cfId: text('cf_id').notNull().unique(),
  name: text('name').notNull(),
  origin: text('origin', { enum: ['created', 'imported'] })
    .notNull()
    .default('created'),
  /** Run cloudflared for this tunnel inside the container. */
  runConnector: integer('run_connector', { mode: 'boolean' }).notNull().default(true),
  isDefault: integer('is_default', { mode: 'boolean' }).notNull().default(false),
  /** Ingress rules Burrow wrote on this tunnel, as `hostname|path` keys, so orphans can be recognised. */
  managedIngress: text('managed_ingress', { mode: 'json' })
    .$type<string[]>()
    .notNull()
    .default(sql`'[]'`),
  createdAt: timestamp('created_at'),
});

/** Desired state of every published service. */
export const proxyHosts = sqliteTable(
  'proxy_hosts',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    subdomain: text('subdomain').notNull(),
    zoneId: text('zone_id').notNull(),
    hostname: text('hostname').notNull(),
    /** Origin URL; with several backends, always the first of `upstreams`. */
    service: text('service').notNull(),
    /** Backends (Upstream JSON array), at least one: the service. Load balanced by Caddy. */
    upstreams: text('upstreams', { mode: 'json' })
      .$type<Upstream[]>()
      .notNull()
      .default(sql`'[]'`),
    /** LoadBalancing JSON: policy and health check. */
    loadBalancing: text('load_balancing', { mode: 'json' })
      .$type<LoadBalancing>()
      .notNull()
      .default(
        sql`'{"policy":"round_robin","healthCheck":{"enabled":false,"path":"/","interval":"5s","timeout":"2s","expectStatus":null}}'`,
      ),
    path: text('path').notNull().default(''),
    /** Tunnel the host is published through. NULL means "the default tunnel" (assigned on next sync). */
    tunnelId: integer('tunnel_id').references(() => tunnels.id, { onDelete: 'set null' }),
    /** Extra `originRequest` keys kept from an imported route (connectTimeout, http2Origin…). */
    originRequestExtra: text('origin_request_extra', { mode: 'json' })
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'`),
    noTlsVerify: integer('no_tls_verify', { mode: 'boolean' }).notNull().default(false),
    httpHostHeader: text('http_host_header').notNull().default(''),
    originServerName: text('origin_server_name').notNull().default(''),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    /** Cloudflare Access protection (one Access application per hostname, see docs/adr/0005). */
    accessEnabled: integer('access_enabled', { mode: 'boolean' }).notNull().default(false),
    accessEmails: text('access_emails', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    accessEmailDomains: text('access_email_domains', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    accessSessionDuration: text('access_session_duration').notNull().default('24h'),
    /** Browser-rendered terminal (`ssh`, `vnc`) for non-HTTP hosts; null = none. */
    accessBrowserRendering: text('access_browser_rendering', { enum: ['ssh', 'vnc'] }),
    /** Service template the host was made from (`jellyfin`, `proxmox`…), for display. */
    template: text('template'),
    /** `docker` when the host is managed by container labels. */
    source: text('source', { enum: ['manual', 'docker'] })
      .notNull()
      .default('manual'),
    /** For Docker hosts: the container name. */
    sourceRef: text('source_ref'),
    /** Temporary host: removed automatically after this time (ISO 8601). */
    expiresAt: text('expires_at'),
    /** Maintenance mode: the route points at Burrow's maintenance server. */
    maintenanceEnabled: integer('maintenance_enabled', { mode: 'boolean' })
      .notNull()
      .default(false),
    maintenanceUntil: text('maintenance_until'),
    /** Page for this host only (MaintenancePage JSON); null = default page. */
    maintenancePage: text('maintenance_page', { mode: 'json' }).$type<MaintenancePage | null>(),
    /** Secret token of the public status badge (`/api/badge/<token>`); null = no badge. */
    badgeToken: text('badge_token').unique(),
    /** Homepage tile (HostHome JSON). */
    home: text('home', { mode: 'json' })
      .$type<HostHome>()
      .notNull()
      .default(sql`'{"visible":true,"title":"","description":"","icon":"","group":""}'`),
    dnsRecordId: text('dns_record_id'),
    syncStatus: text('sync_status', { enum: ['pending', 'synced', 'error', 'drift'] })
      .notNull()
      .default('pending'),
    syncError: text('sync_error'),
    lastSyncedAt: text('last_synced_at'),
    createdAt: timestamp('created_at'),
    updatedAt: timestamp('updated_at').$onUpdate(() => new Date().toISOString()),
  },
  (t) => [
    uniqueIndex('proxy_hosts_hostname_path_idx').on(t.hostname, t.path),
    index('proxy_hosts_zone_idx').on(t.zoneId),
  ],
);

/**
 * Health probe results, kept `MONITORING_RETENTION_DAYS` for uptime history.
 * `checkedAt` is epoch milliseconds (not ISO) so ranges and buckets are cheap.
 */
export const healthChecks = sqliteTable(
  'health_checks',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    hostId: integer('host_id')
      .notNull()
      .references(() => proxyHosts.id, { onDelete: 'cascade' }),
    checkedAt: integer('checked_at').notNull(),
    up: integer('up', { mode: 'boolean' }).notNull(),
    latencyMs: integer('latency_ms'),
    statusCode: integer('status_code'),
    error: text('error'),
  },
  (t) => [index('health_checks_host_time_idx').on(t.hostId, t.checkedAt)],
);

/** Where notifications go. The whole config is encrypted (it holds webhook URLs and tokens). */
export const notificationChannels = sqliteTable('notification_channels', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  type: text('type', { enum: ['discord', 'ntfy', 'webhook'] }).notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  events: text('events', { mode: 'json' })
    .$type<NotificationEvent[]>()
    .notNull()
    .default(sql`'[]'`),
  configEnc: text('config_enc').notNull(),
  lastSentAt: text('last_sent_at'),
  lastError: text('last_error'),
  createdAt: timestamp('created_at'),
});

/**
 * Who changed what, and how to take it back. Never contains secrets: details
 * hold the non-secret fields before and after the change.
 */
export const auditLog = sqliteTable(
  'audit_log',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: integer('user_id'),
    /** Who did it, as shown: an email, `API token "ci"`, `Docker discovery`, `System`… */
    actor: text('actor').notNull().default('System'),
    /** Client IP address, for changes made over HTTP. */
    ip: text('ip'),
    /** First segment of the action (`host`, `tunnel`, `auth`…), for filters. */
    category: text('category').notNull().default(''),
    action: text('action').notNull(),
    target: text('target'),
    /** AuditDetails JSON: what changed. */
    details: text('details', { mode: 'json' }).$type<AuditDetails | null>(),
    /** UndoSpec JSON: how to reverse the change; null when it cannot be undone. */
    undo: text('undo', { mode: 'json' }).$type<UndoSpec | null>(),
    /** Set once the change was undone: when, and the id of the entry that did it. */
    undoneAt: text('undone_at'),
    undoneById: integer('undone_by_id'),
    /** On an undo entry: the entry it reversed. */
    revertOf: integer('revert_of'),
    createdAt: timestamp('created_at'),
  },
  (t) => [
    index('audit_log_created_idx').on(t.createdAt),
    index('audit_log_category_idx').on(t.category),
  ],
);

export type UserRow = typeof users.$inferSelect;
export type SessionRow = typeof sessions.$inferSelect;
export type AuditRow = typeof auditLog.$inferSelect;
export type PasskeyRow = typeof passkeys.$inferSelect;
export type ApiTokenRow = typeof apiTokens.$inferSelect;
export type ZoneRow = typeof zones.$inferSelect;
export type TunnelRow = typeof tunnels.$inferSelect;
export type ProxyHostRow = typeof proxyHosts.$inferSelect;
export type NewProxyHostRow = typeof proxyHosts.$inferInsert;
export type HealthCheckRow = typeof healthChecks.$inferSelect;
export type NotificationChannelRow = typeof notificationChannels.$inferSelect;
