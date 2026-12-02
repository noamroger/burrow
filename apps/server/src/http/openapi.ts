/**
 * The OpenAPI 3 description of the Burrow REST API, generated from the zod
 * schemas of `@burrow/shared` (the same ones the server validates with), so
 * the documentation cannot drift from the code.
 *
 * Served as JSON at `/api/openapi.json` and browsable at `/api/docs`.
 */
import * as s from '@burrow/shared';
import type { ZodTypeAny } from 'zod';
import { z } from 'zod';

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

interface Operation {
  method: Method;
  path: string;
  tag: string;
  summary: string;
  description?: string;
  body?: ZodTypeAny;
  query?: Record<string, { schema: ZodTypeAny; description: string }>;
  /** Response schema for the success status; `null` = no body. */
  response?: ZodTypeAny | null;
  status?: number;
  /** Public routes need no session or token. */
  public?: boolean;
}

const id = { name: 'id', in: 'path', required: true, schema: { type: 'integer' } } as const;

const ops: Operation[] = [
  /* ---- setup & auth ---- */
  {
    method: 'get',
    path: '/api/setup/status',
    tag: 'Auth',
    summary: 'Setup progress',
    response: s.setupStatusSchema,
    public: true,
  },
  {
    method: 'post',
    path: '/api/setup/admin',
    tag: 'Auth',
    summary: 'Create the admin account (only while none exists)',
    body: s.createAdminSchema,
    response: s.meResponseSchema,
    status: 201,
    public: true,
  },
  {
    method: 'post',
    path: '/api/auth/login',
    tag: 'Auth',
    summary: 'Sign in (sets the session cookie, rate limited)',
    description:
      'When the account uses two-factor authentication, no session is opened: the answer is `{ mfaRequired: true, ticket, methods }`. Finish with `/api/auth/login/verify` or the passkey routes within 5 minutes.',
    body: s.loginSchema,
    response: s.loginResponseSchema,
    public: true,
  },
  {
    method: 'post',
    path: '/api/auth/login/verify',
    tag: 'Auth',
    summary: 'Finish a sign-in with a TOTP code or a recovery code',
    body: s.verifyLoginSchema,
    response: s.meResponseSchema,
    public: true,
  },
  {
    method: 'post',
    path: '/api/auth/passkey/options',
    tag: 'Auth',
    summary: 'WebAuthn options to sign in with a passkey',
    description:
      'With `ticket` (from the login answer): second step after the password. Without: passwordless sign-in.',
    body: s.passkeyLoginOptionsInputSchema,
    response: s.passkeyOptionsSchema,
    public: true,
  },
  {
    method: 'post',
    path: '/api/auth/passkey/verify',
    tag: 'Auth',
    summary: "Sign in with the browser's passkey answer",
    body: s.passkeyLoginVerifySchema,
    response: s.meResponseSchema,
    public: true,
  },
  {
    method: 'post',
    path: '/api/auth/logout',
    tag: 'Auth',
    summary: 'Sign out',
    response: null,
    status: 204,
  },
  {
    method: 'get',
    path: '/api/auth/me',
    tag: 'Auth',
    summary: 'Current user and CSRF token',
    response: s.meResponseSchema,
  },
  {
    method: 'post',
    path: '/api/auth/password',
    tag: 'Auth',
    summary: 'Change the password (browser session only)',
    body: s.changePasswordSchema,
    response: null,
    status: 204,
  },
  /* ---- two-factor authentication ---- */
  {
    method: 'get',
    path: '/api/auth/2fa',
    tag: 'Two-factor',
    summary: 'Two-factor status and passkeys (browser session only)',
    response: s.twoFactorStatusSchema,
  },
  {
    method: 'post',
    path: '/api/auth/2fa/totp/setup',
    tag: 'Two-factor',
    summary: 'New TOTP secret and QR code, active once confirmed',
    response: s.totpSetupSchema,
  },
  {
    method: 'post',
    path: '/api/auth/2fa/totp/enable',
    tag: 'Two-factor',
    summary: 'Confirm a code and turn TOTP on',
    description: 'Returns recovery codes when this is the first second factor (shown once).',
    body: s.enableTotpSchema,
    response: s.recoveryCodesSchema,
  },
  {
    method: 'post',
    path: '/api/auth/2fa/totp/disable',
    tag: 'Two-factor',
    summary: 'Turn TOTP off (password required)',
    body: s.confirmPasswordSchema,
    response: null,
    status: 204,
  },
  {
    method: 'post',
    path: '/api/auth/2fa/recovery-codes',
    tag: 'Two-factor',
    summary: 'Replace the recovery codes (password required)',
    body: s.confirmPasswordSchema,
    response: s.recoveryCodesSchema,
  },
  {
    method: 'post',
    path: '/api/auth/2fa/passkeys/options',
    tag: 'Two-factor',
    summary: 'WebAuthn options to create a passkey',
    response: s.passkeyOptionsSchema,
  },
  {
    method: 'post',
    path: '/api/auth/2fa/passkeys',
    tag: 'Two-factor',
    summary: "Save a passkey from the browser's answer",
    body: s.registerPasskeySchema,
    response: s.registeredPasskeySchema,
    status: 201,
  },
  {
    method: 'patch',
    path: '/api/auth/2fa/passkeys/{id}',
    tag: 'Two-factor',
    summary: 'Rename a passkey',
    body: s.renamePasskeySchema,
    response: s.passkeySchema,
  },
  {
    method: 'delete',
    path: '/api/auth/2fa/passkeys/{id}',
    tag: 'Two-factor',
    summary: 'Remove a passkey (password required)',
    body: s.confirmPasswordSchema,
    response: null,
    status: 204,
  },
  /* ---- audit log ---- */
  {
    method: 'get',
    path: '/api/audit',
    tag: 'Audit log',
    summary: 'Who changed what and when, newest first',
    description:
      'Filter with `category`, `q` (searches the action, target, actor and IP), `from`/`to` and `undoable=true`. Page with `before` = `nextBefore`.',
    query: {
      category: { schema: s.auditCategorySchema, description: 'Only this kind of change' },
      q: { schema: z.string(), description: 'Text to search' },
      undoable: {
        schema: z.enum(['true', 'false']),
        description: 'Only changes that can be undone',
      },
      from: { schema: z.string(), description: 'ISO 8601 start' },
      to: { schema: z.string(), description: 'ISO 8601 end' },
      before: { schema: z.number().int(), description: 'Entries older than this id' },
      limit: { schema: z.number().int(), description: '1 to 200 (default 50)' },
    },
    response: s.auditPageSchema,
  },
  {
    method: 'post',
    path: '/api/audit/{id}/undo',
    tag: 'Audit log',
    summary: 'Undo a change',
    description:
      'Reverses the change through the normal services (Cloudflare is re-synced). Refused with 409 when it cannot be undone, was already undone, or was changed again since.',
    response: s.auditUndoResultSchema,
  },
  /* ---- API tokens ---- */
  {
    method: 'get',
    path: '/api/tokens',
    tag: 'API tokens',
    summary: 'List API tokens (browser session only)',
    response: s.apiTokenListSchema,
  },
  {
    method: 'post',
    path: '/api/tokens',
    tag: 'API tokens',
    summary: 'Create an API token (browser session only)',
    description: 'The full token is in this response only. Burrow stores a hash.',
    body: s.createApiTokenSchema,
    response: s.createdApiTokenSchema,
    status: 201,
  },
  {
    method: 'delete',
    path: '/api/tokens/{id}',
    tag: 'API tokens',
    summary: 'Revoke an API token (browser session only)',
    response: null,
    status: 204,
  },
  /* ---- Cloudflare ---- */
  {
    method: 'get',
    path: '/api/cloudflare',
    tag: 'Cloudflare',
    summary: 'Token status, account and permission checks (never the token)',
    response: s.cloudflareSettingsSchema,
  },
  {
    method: 'put',
    path: '/api/cloudflare/token',
    tag: 'Cloudflare',
    summary: 'Verify and save a Cloudflare API token',
    body: s.saveTokenSchema,
    response: s.cloudflareSettingsSchema,
  },
  {
    method: 'delete',
    path: '/api/cloudflare/token',
    tag: 'Cloudflare',
    summary: 'Forget the token and stop cloudflared (hosts are kept)',
    response: null,
    status: 204,
  },
  {
    method: 'get',
    path: '/api/zones',
    tag: 'Cloudflare',
    summary: 'Zones visible with the token, and which ones Burrow may use',
    response: s.zoneListSchema,
  },
  {
    method: 'patch',
    path: '/api/zones/{id}',
    tag: 'Cloudflare',
    summary: 'Enable or disable a zone',
    body: s.updateZoneSchema,
    response: s.zoneSchema,
  },
  /* ---- hosts ---- */
  {
    method: 'get',
    path: '/api/hosts',
    tag: 'Proxy hosts',
    summary: 'List proxy hosts',
    response: s.proxyHostListSchema,
  },
  {
    method: 'post',
    path: '/api/hosts',
    tag: 'Proxy hosts',
    summary: 'Create and publish a proxy host',
    description:
      'All or nothing: 409 `DNS_CONFLICT` when a DNS record not created by Burrow exists.',
    body: s.proxyHostInputSchema,
    response: s.proxyHostSchema,
    status: 201,
  },
  {
    method: 'get',
    path: '/api/hosts/{id}',
    tag: 'Proxy hosts',
    summary: 'Get a proxy host',
    response: s.proxyHostSchema,
  },
  {
    method: 'put',
    path: '/api/hosts/{id}',
    tag: 'Proxy hosts',
    summary: 'Replace a proxy host',
    body: s.proxyHostInputSchema,
    response: s.proxyHostSchema,
  },
  {
    method: 'delete',
    path: '/api/hosts/{id}',
    tag: 'Proxy hosts',
    summary: 'Delete and unpublish a proxy host',
    response: null,
    status: 204,
  },
  {
    method: 'post',
    path: '/api/hosts/{id}/check',
    tag: 'Proxy hosts',
    summary: 'Probe the origin now',
    response: s.originHealthSchema,
  },
  {
    method: 'get',
    path: '/api/hosts/{id}/upstreams',
    tag: 'Proxy hosts',
    summary: 'Live state of the backends',
    description:
      "As seen by Burrow's load balancer (Caddy): `up` gets traffic, `down` failed its health check or a recent request, `unknown` when nothing tells (one backend without health check, Caddy not running, or a host routed directly). `activeRequests` are the requests in flight.",
    response: s.upstreamStatusListSchema,
  },
  /* ---- maintenance ---- */
  {
    method: 'put',
    path: '/api/hosts/{id}/maintenance',
    tag: 'Maintenance',
    summary: 'Turn maintenance mode on or off for a host',
    description:
      'On: the route points at the maintenance server, which answers 503 with the page. `page: null` uses the default page.',
    body: s.hostMaintenanceInputSchema,
    response: s.proxyHostSchema,
  },
  {
    method: 'get',
    path: '/api/maintenance/page',
    tag: 'Maintenance',
    summary: 'Default maintenance page',
    response: s.maintenancePageSchema,
  },
  {
    method: 'put',
    path: '/api/maintenance/page',
    tag: 'Maintenance',
    summary: 'Save the default maintenance page (simple design or full HTML)',
    body: s.maintenancePageSchema,
    response: s.maintenancePageSchema,
  },
  /* ---- templates ---- */
  {
    method: 'get',
    path: '/api/templates',
    tag: 'Proxy hosts',
    summary: 'Service templates (Jellyfin, Home Assistant, Proxmox…) with their origin settings',
    response: s.serviceTemplateListSchema,
  },
  /* ---- docker ---- */
  {
    method: 'get',
    path: '/api/docker',
    tag: 'Docker discovery',
    summary: 'Discovery status and the containers with burrow.* labels',
    response: s.dockerStatusSchema,
  },
  {
    method: 'post',
    path: '/api/docker/scan',
    tag: 'Docker discovery',
    summary: 'Scan the containers now',
    response: s.dockerStatusSchema,
  },
  {
    method: 'put',
    path: '/api/docker/settings',
    tag: 'Docker discovery',
    summary: 'Turn discovery on or off (published hosts are kept when turned off)',
    body: s.dockerSettingsSchema,
    response: s.dockerStatusSchema,
  },
  /* ---- tunnels ---- */
  {
    method: 'get',
    path: '/api/tunnels',
    tag: 'Tunnels',
    summary: 'List tunnels',
    response: s.tunnelListSchema,
  },
  {
    method: 'post',
    path: '/api/tunnels',
    tag: 'Tunnels',
    summary: 'Create a remotely managed tunnel',
    body: s.createTunnelSchema,
    response: s.tunnelSummarySchema,
    status: 201,
  },
  {
    method: 'get',
    path: '/api/tunnels/available',
    tag: 'Tunnels',
    summary: 'Tunnels of the account that Burrow does not manage yet',
    response: s.availableTunnelListSchema,
  },
  {
    method: 'post',
    path: '/api/tunnels/import',
    tag: 'Tunnels',
    summary: 'Import an existing tunnel and, optionally, its routes',
    body: s.importTunnelSchema,
    response: s.importTunnelResultSchema,
    status: 201,
  },
  {
    method: 'get',
    path: '/api/tunnels/{id}',
    tag: 'Tunnels',
    summary: 'Tunnel status, connectors and cloudflared state',
    response: s.tunnelInfoSchema,
  },
  {
    method: 'patch',
    path: '/api/tunnels/{id}',
    tag: 'Tunnels',
    summary: 'Change "run connector" or make the tunnel the default one',
    body: s.updateTunnelSchema,
    response: s.tunnelSummarySchema,
  },
  {
    method: 'delete',
    path: '/api/tunnels/{id}',
    tag: 'Tunnels',
    summary: 'Remove a tunnel without hosts',
    description:
      'Stops its connector and removes what Burrow wrote on it. Tunnels Burrow created are also deleted on Cloudflare unless `deleteOnCloudflare=false`.',
    query: {
      deleteOnCloudflare: {
        schema: z.enum(['true', 'false']),
        description: 'Also delete the tunnel in the Cloudflare account',
      },
    },
    response: null,
    status: 204,
  },
  ...(['start', 'stop', 'restart'] as const).map((action): Operation => ({
    method: 'post',
    path: `/api/tunnels/{id}/${action}`,
    tag: 'Tunnels',
    summary: `${action[0]!.toUpperCase()}${action.slice(1)} the tunnel's cloudflared`,
    response: s.supervisorStatusSchema,
    status: 202,
  })),
  {
    method: 'get',
    path: '/api/tunnel',
    tag: 'Tunnels',
    summary: 'Default tunnel status (v0.1 route)',
    response: s.tunnelInfoSchema,
  },
  /* ---- sync & logs ---- */
  {
    method: 'get',
    path: '/api/sync',
    tag: 'Sync',
    summary: 'Result of the last synchronisation',
    response: s.syncResultSchema,
  },
  {
    method: 'post',
    path: '/api/sync',
    tag: 'Sync',
    summary: 'Make Cloudflare match Burrow now',
    response: s.syncResultSchema,
  },
  {
    method: 'get',
    path: '/api/logs',
    tag: 'Logs',
    summary: 'Recent cloudflared and Burrow log lines',
    query: {
      limit: { schema: z.number().int().min(1).max(2000), description: 'Lines (default 500)' },
    },
    response: s.logListSchema,
  },
  {
    method: 'get',
    path: '/api/logs/stream',
    tag: 'Logs',
    summary: 'Live log stream (Server-Sent Events)',
    description:
      '`event: log` with a LogLine, `event: state` with a supervisor status and its `tunnelId`. Resume with `Last-Event-ID`.',
  },
  /* ---- drift ---- */
  {
    method: 'get',
    path: '/api/drift',
    tag: 'Drift',
    summary: 'Last comparison between Cloudflare and Burrow',
    response: s.driftReportSchema,
  },
  {
    method: 'post',
    path: '/api/drift/check',
    tag: 'Drift',
    summary: 'Compare Cloudflare with Burrow now (writes nothing)',
    response: s.driftReportSchema,
  },
  {
    method: 'post',
    path: '/api/drift/resolve',
    tag: 'Drift',
    summary: 'Revert the differences, or keep the Cloudflare version where possible',
    body: s.resolveDriftSchema,
    response: s.driftReportSchema,
  },
  {
    method: 'put',
    path: '/api/drift/settings',
    tag: 'Drift',
    summary: 'Turn automatic repair on or off',
    body: s.driftSettingsSchema,
    response: s.driftReportSchema,
  },
  /* ---- backups ---- */
  {
    method: 'get',
    path: '/api/backups',
    tag: 'Backups',
    summary: 'Backup settings, last run and the files at the destination',
    response: s.backupStatusSchema,
  },
  {
    method: 'put',
    path: '/api/backups/settings',
    tag: 'Backups',
    summary: 'Set the schedule, retention and destination (local or S3/R2)',
    description: 'Omit `s3.secretAccessKey` to keep the saved secret.',
    body: s.backupSettingsInputSchema,
    response: s.backupStatusSchema,
  },
  {
    method: 'post',
    path: '/api/backups',
    tag: 'Backups',
    summary: 'Back up now',
    description: 'Always 200: `ok` and `error` say whether it worked.',
    response: s.backupRunSchema,
  },
  {
    method: 'get',
    path: '/api/backups/{name}',
    tag: 'Backups',
    summary: 'Download a backup (gzipped SQLite database)',
    description: 'Responds with `application/gzip`.',
  },
  /* ---- config ---- */
  {
    method: 'get',
    path: '/api/config/export',
    tag: 'Configuration',
    summary: 'Export zones, tunnels and hosts as JSON (no secrets)',
    response: s.configDocumentSchema,
  },
  {
    method: 'post',
    path: '/api/config/import',
    tag: 'Configuration',
    summary: 'Import a configuration document (merge or replace, optional dry run)',
    body: s.configImportSchema,
    response: s.configImportReportSchema,
  },
  /* ---- monitoring ---- */
  {
    method: 'get',
    path: '/api/monitoring',
    tag: 'Monitoring',
    summary: 'Uptime, response time and latest probes of every host',
    response: s.monitoringOverviewSchema,
  },
  {
    method: 'get',
    path: '/api/monitoring/hosts/{id}',
    tag: 'Monitoring',
    summary: 'History of one host: uptime, response time buckets and incidents',
    query: {
      range: { schema: s.monitoringRangeSchema, description: '24h (default), 7d or 30d' },
    },
    response: s.hostMonitorDetailSchema,
  },
  {
    method: 'post',
    path: '/api/monitoring/hosts/{id}/badge',
    tag: 'Monitoring',
    summary: 'Turn on the public status badge, or replace its secret URL',
    response: s.badgeResponseSchema,
  },
  {
    method: 'delete',
    path: '/api/monitoring/hosts/{id}/badge',
    tag: 'Monitoring',
    summary: 'Turn off the public status badge',
    response: null,
    status: 204,
  },
  {
    method: 'get',
    path: '/api/badge/{token}',
    tag: 'Monitoring',
    summary: 'Public status badge (SVG image)',
    description:
      'Returns `image/svg+xml`, embeddable from any site. `.svg` may be appended to the token.',
    query: {
      label: { schema: z.string().max(40), description: 'Text on the left (default: hostname)' },
      theme: { schema: z.enum(['soil', 'chalk']), description: 'soil (dark, default) or chalk' },
    },
    public: true,
  },
  /* ---- homepage ---- */
  {
    method: 'get',
    path: '/api/homepage/settings',
    tag: 'Homepage',
    summary: 'Homepage settings',
    response: s.homepageSettingsSchema,
  },
  {
    method: 'put',
    path: '/api/homepage/settings',
    tag: 'Homepage',
    summary: 'Change the homepage settings (on/off, public or private, title, public hostname)',
    body: s.homepageSettingsSchema,
    response: s.homepageSettingsSchema,
  },
  {
    method: 'get',
    path: '/api/home',
    tag: 'Homepage',
    summary: 'The homepage: services with their public link, icon and status',
    description:
      'Public when the homepage is public, otherwise needs a session or a token. 404 when the homepage is off. Never contains origin service URLs.',
    response: s.homeDataSchema,
    public: true,
  },
  {
    method: 'get',
    path: '/api/home/icons/{id}',
    tag: 'Homepage',
    summary: 'Icon of a service on the homepage (image)',
    description: 'Same access rules as `GET /api/home`. 404 when the service has no icon.',
    public: true,
  },
  /* ---- traffic ---- */
  {
    method: 'get',
    path: '/api/traffic',
    tag: 'Traffic',
    summary: 'Requests and bandwidth of every host over 24 hours (Cloudflare Analytics)',
    description:
      'Needs the optional token permission Zone › Analytics › Read; `error` says why when unavailable.',
    response: s.trafficOverviewSchema,
  },
  {
    method: 'get',
    path: '/api/traffic/hosts/{id}',
    tag: 'Traffic',
    summary: 'Traffic of one host: requests, bandwidth, status codes, countries',
    query: {
      range: { schema: s.monitoringRangeSchema, description: '24h (default), 7d or 30d' },
    },
    response: s.hostTrafficSchema,
  },
  /* ---- notifications ---- */
  {
    method: 'get',
    path: '/api/notifications',
    tag: 'Notifications',
    summary: 'Notification channels (secrets are never returned)',
    response: s.channelListSchema,
  },
  {
    method: 'post',
    path: '/api/notifications/channels',
    tag: 'Notifications',
    summary: 'Add a Discord, ntfy or webhook channel',
    description:
      'Generic webhooks receive `POST` requests with a JSON body (see WebhookPayload) and the `X-Burrow-Event` header; with a secret, `X-Burrow-Signature: sha256=<hex HMAC-SHA256 of the body>`.',
    body: s.channelInputSchema,
    response: s.channelSchema,
    status: 201,
  },
  {
    method: 'put',
    path: '/api/notifications/channels/{id}',
    tag: 'Notifications',
    summary: 'Update a channel (omitted secrets are kept)',
    body: s.channelInputSchema,
    response: s.channelSchema,
  },
  {
    method: 'delete',
    path: '/api/notifications/channels/{id}',
    tag: 'Notifications',
    summary: 'Delete a channel',
    response: null,
    status: 204,
  },
  {
    method: 'post',
    path: '/api/notifications/channels/{id}/test',
    tag: 'Notifications',
    summary: 'Send a test message (200 even when delivery failed)',
    response: s.channelTestResultSchema,
  },
  /* ---- health ---- */
  {
    method: 'get',
    path: '/api/health',
    tag: 'Health',
    summary: 'Liveness (used by the Docker healthcheck)',
    response: s.healthResponseSchema,
    public: true,
  },
];

/**
 * JSON Schema (OpenAPI 3.0 flavour) for a zod schema. Request bodies and
 * query parameters describe what the client may send (`input`: fields with a
 * default are optional); responses describe what the server returns.
 */
function schema(zod: ZodTypeAny, io: 'input' | 'output' = 'output'): Record<string, unknown> {
  const json = z.toJSONSchema(zod, {
    target: 'openapi-3.0',
    io,
    unrepresentable: 'any',
  }) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

/** Build the OpenAPI document. */
export function buildOpenApi(version: string): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  const errorResponse = {
    description: 'Error',
    content: { 'application/json': { schema: schema(s.apiErrorSchema) } },
  };
  for (const op of ops) {
    const parameters: unknown[] = [];
    if (op.path.includes('{id}')) parameters.push(id);
    if (op.path.includes('{token}')) {
      parameters.push({ name: 'token', in: 'path', required: true, schema: { type: 'string' } });
    }
    if (op.path.includes('{name}')) {
      parameters.push({ name: 'name', in: 'path', required: true, schema: { type: 'string' } });
    }
    for (const [name, q] of Object.entries(op.query ?? {})) {
      parameters.push({
        name,
        in: 'query',
        required: false,
        description: q.description,
        schema: schema(q.schema, 'input'),
      });
    }
    const status = String(op.status ?? 200);
    const success =
      op.response === null || op.response === undefined
        ? {
            description: op.response === undefined ? 'See description' : 'Success, no content',
          }
        : {
            description: 'Success',
            content: { 'application/json': { schema: schema(op.response) } },
          };
    paths[op.path] ??= {};
    paths[op.path]![op.method] = {
      tags: [op.tag],
      summary: op.summary,
      ...(op.description ? { description: op.description } : {}),
      ...(parameters.length ? { parameters } : {}),
      ...(op.body
        ? {
            requestBody: {
              required: true,
              content: { 'application/json': { schema: schema(op.body, 'input') } },
            },
          }
        : {}),
      responses: { [status]: success, default: errorResponse },
      ...(op.public ? { security: [] } : {}),
    };
  }
  return {
    openapi: '3.0.3',
    info: {
      title: 'Burrow API',
      version,
      description: [
        'REST API of Burrow, the web UI for Cloudflare Tunnel. Everything the web UI does goes through it.',
        '',
        '**Authentication**: create an API token in *Settings › API tokens* and send it as',
        '`Authorization: Bearer burrow_…`. Requests with a token need no CSRF header.',
        'The web UI uses a session cookie instead; mutating requests then need the',
        '`X-CSRF-Token` header returned by `GET /api/auth/me`.',
        '',
        'Errors always look like `{ "error": { "code": "DNS_CONFLICT", "message": "…" } }`.',
      ].join('\n'),
      license: { name: 'MIT', url: 'https://github.com/noamroger/burrow/blob/main/LICENSE' },
    },
    servers: [{ url: '/' }],
    tags: [...new Set(ops.map((o) => o.tag))].map((name) => ({ name })),
    components: {
      securitySchemes: {
        apiToken: { type: 'http', scheme: 'bearer', description: 'Burrow API token' },
        session: { type: 'apiKey', in: 'cookie', name: 'burrow_session' },
      },
    },
    security: [{ apiToken: [] }, { session: [] }],
    paths,
  };
}
