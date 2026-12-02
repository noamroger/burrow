/**
 * Minimal client for Caddy's admin API. Burrow only uses three endpoints:
 *
 * - `POST /load`: replace the whole configuration (validated and applied
 *   atomically by Caddy; the old one stays in place if the new one fails);
 * - `GET /reverse_proxy/upstreams`: requests in flight and passive failures
 *   per backend address;
 * - `GET /metrics`: the `caddy_reverse_proxy_upstreams_healthy` gauge (active
 *   health checks), which the upstreams endpoint does not report.
 *
 * The admin API listens on a unix socket in the container's private /tmp, so
 * nothing outside the container (not even the host network) can reach it.
 */
import { request } from 'node:http';

/** One entry of `GET /reverse_proxy/upstreams`. */
export interface CaddyUpstream {
  address: string;
  num_requests: number;
  fails: number;
}

export class CaddyAdminError extends Error {
  constructor(
    message: string,
    /** HTTP status from Caddy; undefined when Caddy could not be reached at all. */
    readonly status?: number,
  ) {
    super(message);
    this.name = 'CaddyAdminError';
  }
}

/**
 * Where the admin API listens, from a Caddy network address:
 * `unix//tmp/burrow/admin.sock|0600` (socket) or `127.0.0.1:2019` (TCP).
 */
export function parseAdminAddress(
  address: string,
): { socketPath: string } | { host: string; port: number } {
  const v = address.trim();
  if (v.startsWith('unix/'))
    return { socketPath: v.slice('unix/'.length).replace(/\|[0-7]+$/, '') };
  const m = /^(.*):(\d+)$/.exec(v);
  if (!m) throw new Error(`Unsupported Caddy admin address "${address}"`);
  return { host: m[1]!.replace(/^\[|\]$/g, '') || '127.0.0.1', port: Number(m[2]) };
}

export interface CaddyAdmin {
  load(config: unknown): Promise<void>;
  upstreams(): Promise<CaddyUpstream[]>;
  /** Active health per backend address (true = healthy), from `/metrics`. */
  healthy(): Promise<Map<string, boolean>>;
}

/** Read `caddy_reverse_proxy_upstreams_healthy{upstream="…"} 1` lines. */
export function parseHealthyMetric(text: string): Map<string, boolean> {
  const out = new Map<string, boolean>();
  const re = /^caddy_reverse_proxy_upstreams_healthy\{upstream="([^"]*)"\}\s+(\S+)/gm;
  for (const m of text.matchAll(re)) out.set(m[1]!, Number(m[2]) === 1);
  return out;
}

export class CaddyAdminClient implements CaddyAdmin {
  private readonly target: ReturnType<typeof parseAdminAddress>;

  constructor(
    address: string,
    private readonly timeoutMs = 10_000,
  ) {
    this.target = parseAdminAddress(address);
  }

  async load(config: unknown): Promise<void> {
    await this.call('POST', '/load', JSON.stringify(config));
  }

  async upstreams(): Promise<CaddyUpstream[]> {
    const body = await this.call('GET', '/reverse_proxy/upstreams');
    const parsed = JSON.parse(body || '[]') as unknown;
    return Array.isArray(parsed) ? (parsed as CaddyUpstream[]) : [];
  }

  async healthy(): Promise<Map<string, boolean>> {
    return parseHealthyMetric(await this.call('GET', '/metrics'));
  }

  private call(method: 'GET' | 'POST', path: string, body?: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          ...('socketPath' in this.target
            ? { socketPath: this.target.socketPath }
            : { host: this.target.host, port: this.target.port }),
          method,
          path,
          // Caddy checks the Host of admin requests; a local name is always accepted.
          headers: {
            host: 'localhost',
            ...(body !== undefined
              ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }
              : {}),
          },
          timeout: this.timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            const status = res.statusCode ?? 0;
            if (status >= 200 && status < 300) return resolve(text);
            let message = text.trim();
            try {
              message = (JSON.parse(text) as { error?: string }).error ?? message;
            } catch {
              // plain text error
            }
            reject(new CaddyAdminError(message || `HTTP ${status}`, status));
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error('Caddy admin API timed out')));
      req.on('error', (err) => reject(new CaddyAdminError(err.message)));
      if (body !== undefined) req.write(body);
      req.end();
    });
  }
}
