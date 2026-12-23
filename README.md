<img src="site/public/logo.svg" width="72" alt="">

# Understub

[understub.com](https://understub.com) · [![CI](https://github.com/understub/understub/actions/workflows/ci.yml/badge.svg)](https://github.com/understub/understub/actions/workflows/ci.yml)

A stand-in for flaky or unfinished APIs. Understub sits between your app and its downstream services. While they are healthy it passes traffic through and learns from it. When one goes down it answers with a recording or realistic synthetic data, and returns to live data once the service recovers.

## Start

Needs Node.js 22.18 or later. Understub is an early version and is not on npm yet.

```sh
git clone https://github.com/understub/understub.git
cd understub
npm install && npm run build
node dist/cli.js init     # creates understub.yaml
node dist/cli.js start
```

Then change your app's base URL from `https://orders.staging.example.com` to `http://localhost:4010/orders`. `npm run demo` starts a fake unreliable service to experiment with.

## Where a response comes from

Every proxied response has an `x-understub-source` header:

| Source | Meaning |
|---|---|
| `live` | The real service answered |
| `recording` | Same method, path, query and body as an earlier successful response |
| `synthetic` | Generated from the OpenAPI spec, or else from the learned shape |
| `none` | Nothing is known about this endpoint (502) |

Mocked responses also carry `x-understub-reason`. `GET /__understub/status` shows the state of each service.

Only connection errors, timeouts, 502, 503 and 504 count as an outage. Other errors, including 500, pass through so real bugs stay visible.

## Settings

`understub init` writes a commented config covering the per-service settings. Global settings: `host`, `port`, `dataDir`, `cors`, `redact`, `maxBodyBytes`, `maxRecordings`.

## Good to know

- **Mocked writes save nothing.** They return a realistic success, and later reads will not include the change. A write that timed out may still have reached the real service.
- **Recordings are shared between users** of one Understub. If responses differ by tenant or user, list the deciding header under `vary`.
- **Secrets:** request headers and bodies, and `set-cookie`, are never stored. Token-like fields are redacted by name and format. That is a best effort, so add your own under `redact`. Other response data is stored as is; do not point this at production.
- **Understub has no login of its own.** It listens on localhost by default. On a shared host, keep it on an internal network.
- Only JSON (and empty) responses are recorded. Integers above 2^53 lose precision when replayed.
- OpenAPI `$ref`s to other files are not supported; bundle the spec first.

## Develop

`npm test`, `npm run typecheck`. The landing page is its own project in `site/` and deploys from `main`. Data lives in `.understub/` as readable JSON.

## License

[MIT](LICENSE)
