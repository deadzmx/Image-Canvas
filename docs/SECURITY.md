# Security And Privacy Guide

Use this before changing credential handling, provider config, OAuth, cloud storage, generated assets, logs, Docker, or local runtime data.

## Security Model

`gpt-image-canvas` is designed for local workstation use. It stores project state, generated assets, generation history, provider settings, Agent LLM settings, optional cloud storage settings, and Codex OAuth token records in local runtime data.

Do not treat the app as safe for public internet exposure without adding explicit authentication and network controls.

## Secrets

Secrets may come from:

- `.env` or runtime environment variables.
- Local provider config stored in SQLite.
- Agent LLM config stored in SQLite.
- Cloud storage credentials such as COS `SecretId` / `SecretKey` or S3-compatible access keys stored in SQLite.
- Codex OAuth tokens stored in SQLite.

Rules:

- Never commit `.env`, `data/`, SQLite databases, generated images, `.ralph/`, `.codex-temp/`, or build output.
- Never log raw API keys, OAuth tokens, cloud storage secrets, or saved provider values.
- Read APIs should return masked secrets only. The cloud storage config is the documented exception: secret keys (COS `SecretKey`, S3 `Secret Access Key`) are masked, while the identifiers (COS `SecretId`, S3 `Access Key ID`) are returned as entered so the settings form can refill them.
- Preserve existing secret values only when the request explicitly uses a preserve flag or leaves a masked value unchanged.
- If a real key was committed, rotate it. `.gitignore` does not remove secrets from Git history.

## Local Data

Generated images can contain private user content. Treat local assets and previews as sensitive by default.

The browser keeps short-lived Agent recovery copies in `localStorage`: an active run record with a 15-minute TTL and the latest conversation messages with a 24-hour TTL. They exist so a closed tab can reconnect or restore the last streamed messages, are used only when newer than the server copy, and are cleared after a successful reconnect or conversation save. Keep them in mind when documenting browser-data deletion.

Canvas snapshots are also written to a separate IndexedDB database as a 7-day local recovery draft while autosave runs, on page hide, and when the tab becomes hidden. A draft is restored automatically only when it matches the server revision; otherwise the user must explicitly restore or discard it. Successful server saves delete the draft. Agent conversations use optimistic revisions so a second tab cannot silently overwrite newer transcript revisions.

When adding browser tests that save fake credentials, clear or restore local test configuration before finishing. Do not leave real-looking secrets in `data/`.

## API And Error Handling

- Validate JSON bodies and content types before using request data.
- Prefer stable error codes from shared contracts or API helpers.
- Do not pass raw upstream provider errors directly to clients if they may contain credentials or request internals.
- Do not expose filesystem paths, shell details, environment contents, or database internals through API responses.
- Every request is checked against a Host allowlist: loopback hosts are allowed by default, and `ALLOWED_HOSTS` adds reverse-proxy or LAN addresses. State-changing requests (`POST`, `PUT`, `PATCH`, `DELETE`) and the Agent WebSocket handshake also validate `Origin`. Requests without an `Origin` header (curl, local scripts) are allowed when their Host is allowed. An `Origin` that cannot be parsed, or whose host matches neither the request `Host` header nor a loopback hostname (`localhost`, `127.0.0.1`, `::1`), is rejected with `403 forbidden_origin`. The Host check blocks DNS-rebinding pages that resolve an attacker domain to loopback. This keeps other web pages from calling the unauthenticated local API, but it is not a substitute for authentication: any local process or local page served from loopback can still call it.
- JSON endpoints require an explicit `Content-Type: application/json` (or `+json`); requests without it are rejected with `400 unsupported_media_type`.

## Docker

With real credentials present, validate Docker config with:

```sh
docker compose config --quiet --no-env-resolution
```

Avoid plain `docker compose config` because it can expand and print env values.

Both Compose files publish the port on `127.0.0.1` by default (`BIND_ADDRESS`), because the API has no authentication. Setting `BIND_ADDRESS=0.0.0.0` exposes it to the network; only do that on a trusted network, add the address to `ALLOWED_HOSTS`, and add your own access controls.

## Review Checklist

- Are all user inputs validated before storage or provider calls?
- Are secrets masked in API responses and UI?
- Are logs free of keys, tokens, request headers, and credential-bearing URLs?
- Are generated files written only under `DATA_DIR`?
- Are asset reads constrained to the expected asset directory?
- Does the change avoid exposing the local app publicly by default?

