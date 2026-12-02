# 7. Caddy as the load balancer for HTTP hosts

Status: accepted (2026-12-02)

## Context

A `cloudflared` ingress rule has one `service`. Running the same app twice
(two Docker hosts, a blue/green pair, a NAS and its backup) meant two
hostnames, or a load balancer set up by hand next to Burrow. Cloudflare's own
Load Balancing is a paid add-on and needs origins reachable from the
internet or through its own pools.

## Decision

- **Caddy** sits between `cloudflared` and the backends of every HTTP(S)
  host: `cloudflared ──unix socket──▶ Caddy ──▶ backends`. Its
  `reverse_proxy` handler already has the policies we need (weighted round
  robin, first, least_conn, client IP hash, cookie), active and passive
  health checks, websockets, and keeps the `Host` header.
- The **official release binary** is pinned in the Dockerfile with its
  sha512 (like `cloudflared` and tini), no `xcaddy` build: no plugin is
  needed. Renovate bumps it, `docker/update-caddy.sh` refreshes the checksums.
- **Burrow is the source of truth.** Every change rebuilds Caddy's complete
  JSON configuration from SQLite (`buildCaddyConfig`, a pure function) and
  sends it with `POST /load`; no Caddyfile, no partial `PATCH`. The same
  document is written to a file that Caddy loads when it (re)starts, and each
  reconciler pass re-applies it, so a restarted Caddy always converges.
- **Validate before saving.** A host change builds the candidate config and
  applies it first. If Caddy refuses it (HTTP error on `/load`), Burrow
  answers `422 PROXY_CONFIG_REJECTED` and saves nothing; Caddy keeps its
  previous configuration.
- **No TCP port.** Burrow's UI already uses 8080, and any port would be
  reachable with `network_mode: host`. The listener and the admin API are
  **unix sockets** (mode 0600) in `CADDY_RUNTIME_DIR` (mode 0700), with
  `admin.config.persist: false` and `automatic_https` disabled (TLS ends at
  Cloudflare's edge).
- **Supervised by Node**, like `cloudflared` (ADR 0002): the `Supervisor`
  became generic over a `SupervisedProgram` (arguments, log parser,
  readiness line). Caddy starts before the tunnels, its JSON logs go to the
  log viewer with health check chatter hidden.
- **Which hosts go through Caddy**: `http://` and `https://` services whose
  tunnel runs its connector in the container (a remote connector cannot reach
  the socket) and that have no imported `originRequest` options Caddy cannot
  reproduce. The others keep their plain ingress rule, exactly as before, and
  cannot have several backends or health checks (the API answers 400 with
  the reason). Without a Caddy binary (`CADDY_PATH` empty), every host is
  direct.
- **Live state**: Caddy's `/reverse_proxy/upstreams` only reports requests in
  flight and passive failures; active health is in the
  `caddy_reverse_proxy_upstreams_healthy` gauge of `/metrics`, refreshed
  every 10 s. Burrow combines the gauge with health check results read from
  Caddy's log as they happen, so a stopped backend turns red in about one
  check interval (≈5 s with the defaults) rather than up to 10 s later.
- **Visitor IP**: Caddy sees every request coming from the local socket, so
  "same visitor" uses `client_ip_hash` with `CF-Connecting-IP` and
  `X-Forwarded-For` trusted from the socket only.

## Consequences

- The image grows by about 50 MB (the Caddy binary), and one more process
  idles at a few tens of MB.
- Existing hosts get a single upstream (migration 0014). With one backend and
  no health check, Caddy forwards requests as `cloudflared` did, with the same
  `Host` and `X-Forwarded-For` headers.
- An HTTP host's ingress rule now points at `unix:<runtime dir>/caddy.sock`.
  Drift detection compares against that, not against the backend URL.
- If Caddy stops, its hosts answer 502 until the supervisor restarts it
  (backoff from 1 s). Direct hosts are not affected.
