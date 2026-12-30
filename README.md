<img src="https://understub.com/logo.svg" width="72" alt="">

# Understub

[understub.com](https://understub.com) · [![CI](https://github.com/understub/understub/actions/workflows/ci.yml/badge.svg)](https://github.com/understub/understub/actions/workflows/ci.yml)

A stand-in for flaky or unfinished APIs. Understub sits between your app and its downstream services. While they are healthy it passes traffic through and learns from it. When one goes down it answers with a recording or realistic synthetic data, and returns to live data once the service recovers.

## Start

Needs Node.js 22.18 or later. Understub is an early version.

```sh
npx understub init     # creates understub.yaml
npx understub start
```

Then change the address your app calls for data, from `https://orders.staging.example.com` to `http://localhost:4010/orders`. The address of the app itself stays the same.

### If your app needs a login cookie

Say you open `https://local.example.com` because it shares a login cookie with staging. The browser does not send that cookie to `localhost:4010`, so let your dev server pass the calls on instead:

```js
// vite.config.js
server: {
  proxy: {
    '/orders': { target: 'http://localhost:4010' },        // the app now calls /orders/...
    '/__understub': { target: 'http://localhost:4010' },   // for the in-app button
  },
},
```

```yaml
# understub.yaml: every address you open the app on
cors: [https://local.example.com]
```

Cookies, and tokens your app keeps in localStorage, then reach the real service as before. Any dev server with a proxy works the same way. Load the button from `/__understub/widget.js`.

Without HTTPS you can skip the proxy and call `http://local.example.com:4010/orders`, since cookies are shared between ports.

### If each country has its own domain

When a page on `.dk` calls services on `.dk`, and a page on `.se` calls them on `.se`, use `{tld}`:

```yaml
tlds: [com, dk, se]        # the first is used when a request does not tell
cors: ["https://local.example.{tld}"]
services:
  orders:
    target: https://orders.staging.example.{tld}
```

Requests then go to the same domain as the page, so its cookies and origin match. Behind a proxy or a server of your own, Understub looks at `X-Forwarded-Host`.

All countries share their recordings, so what was learned on `.dk` also stands in on `.se`. If their data differs, [keep them apart](#if-responses-differ-by-user-country-or-language) with `vary: ["{tld}"]`.

### If responses differ by user, country or language

Recordings are shared by everyone who uses the same Understub, so a mocked answer can be one that another user got. List what tells them apart under `vary`:

```yaml
services:
  orders:
    target: https://orders.staging.example.{tld}
    vary:
      - accept-language                             # any request header
      - "{tld}"                                     # the country, as above; needs the quotes
      - { header: authorization, claims: [sub] }    # the user, from the token (JWT) in this header
```

- **Tokens** change at every login, so name the claims that stay the same. Use dots for nested ones, such as `user.id`. If a token has none of them, the whole header counts: users stay apart, but nothing is replayed after a new login.
- **Only hashes** of these values are stored.
- **Without a recording of their own,** users get synthetic data. What Understub learned about an endpoint is still shared, so example texts and numbers in it can come from another user, country or language. The `x-understub-source` header and the in-app button show when that happens.
- **Changing `vary`** means recording again. Use [purge](#remove-stored-data) to clear old data and learned examples.

## Privacy controls for shared staging

A starting point when an authenticating gateway supplies trusted tenant and user IDs is shown below. The gateway must overwrite client-supplied identity headers and prevent direct access to the proxy.

```yaml
token: ${UNDERSTUB_TOKEN}
allowLocalOrigins: false
cors: [https://app.staging.example.com]
services:
  orders:
    target: https://orders.staging.example.com
    passthrough: [/auth, /session]
    vary: [x-tenant-id, x-user-id]
    strictVary: true
    maxAge: 7d
    writes: reject
```

- **Passthrough** matches a literal path below the service prefix and its children, ignoring case. `/auth` matches `/auth/login` but leaves `/authors` alone. These routes go directly to the target even during outages. They skip recording, learning, replay, remembered writes, identity matching and outage tracking. In forced Mock mode they return 503 without contacting the target. Ambiguous encoded paths are also excluded when this option is enabled. Keep sensitive routes outside the proxy if you cannot guarantee the same path rules upstream.
- **Strict matching** requires all listed headers and JWT claims for other requests. Missing values give 400 before forwarding. Strict recordings use separate keys, so record again. There is no shared learning or fallback to another user's learned examples. OpenAPI generation remains available. Understub does not verify JWT signatures or authenticate callers. Use verified identities and keep different trust groups on separate stores.
- **Maximum age** limits exact replay and export by recording timestamp. Use `ms`, `s`, `m`, `h` or `d`. It defaults to unlimited. Older data stays in storage and learned examples may still be used unless strict matching is on. Use purge to erase stored data.
- **Reject mocked writes** keeps live writes enabled. When a write cannot go live, Understub returns the upstream gateway error or 503 instead of inventing success. A timed-out operation may have reached the service. Check before retrying.
- **Browser origins** normally include localhost. Set `allowLocalOrigins: false` to require explicit cross-origin entries and disable the wildcard. CORS controls browser access only.

### Remove stored data

Stop all instances that use the folder or database first. Preview one configured service, then use the second command only if you intend to delete its data.

```sh
npx understub purge orders
npx understub purge orders --apply
```

This removes that service's recordings, learned shapes, remembered database writes, changes and outages. Other services, configuration, mode overrides, breaker state and external backups are preserved. Running replicas can repopulate deleted data. Purge old data before changing privacy rules if it contains information that should no longer be shared.

## Where a response comes from

Every proxied response has an `x-understub-source` header:

| Source | Meaning |
|---|---|
| `live` | The real service answered |
| `recording` | Same method, path, query, body and `vary` values as an earlier successful response |
| `synthetic` | Generated from the OpenAPI spec, or else from the learned shape |
| `none` | No response available, or a request blocked by policy |

The widget and `x-understub-match` explain the decision. Look for `exact`, `learned`, `openapi`, `remembered`, `live` or `passthrough`. An `expired-` prefix means an older recording was skipped. Other outcomes include `expired`, `miss`, `missing-identity` and `write-rejected`. The widget omits query strings.

Mocked responses also carry `x-understub-reason`. The status page at `/__understub` shows what is mocked and why, and lets you switch a service between Auto, Live and Mock. Without a database, that lasts until the next restart.

Only connection errors, timeouts, 502, 503 and 504 count as an outage. Other errors, including 500, pass through so real bugs stay visible.

## See it in your app

Add this to your app in development and staging, before its other scripts:

```html
<script src="http://localhost:4010/__understub/widget.js"></script>
```

While something is mocked, a small button appears in the corner. It opens a panel with the requests this page made, where each answer came from, and the mode switches. When everything is live, there is no button. Add `data-position="left"` to move it.

Leave it out of production builds. If your app runs anywhere but localhost, list its origin under `cors`. With a content security policy, allow Understub's address in `script-src` and `connect-src`.

## Fill it before you need it

Understub can only stand in for what it has seen, or what a spec describes. Besides normal use, there are two quick ways to teach it. Stop a running Understub that uses the same folder first.

- **From a browser:** use your app, save the network tab as a HAR file, then run `npx understub import session.har`. Choose the option that includes sensitive data only if you need it; Understub redacts what it recognises, but the HAR file itself keeps everything.
- **From a colleague or staging:** `npx understub pull https://understub.staging.example.com` copies its recordings and rebuilds learned shapes locally using your redaction settings. Examples from evicted recordings are not transferred. The other side needs a `token` in its config; pass it as `UNDERSTUB_TOKEN`.

## When an API changes

Live responses are compared with earlier ones, and with the OpenAPI spec if there is one. A field that disappears, changes type or becomes null is logged, shown on the status page and listed by `npx understub changes`. Only field names are stored, not values.

## Run it for a team

```sh
echo "UNDERSTUB_TOKEN=$(openssl rand -hex 16)" > .env
docker compose up -d
```

`compose.yaml` expects your `understub.yaml` next to it, with `token: ${UNDERSTUB_TOKEN}`. Without a token, modes can only be switched on the same machine and nothing can be pulled.

Everything is kept as JSON files in `dataDir`: `.understub` next to your config, or the `/data` volume in the container.

| Kept on disk | Only in memory |
|---|---|
| Recordings, learned shapes, API changes, outages | Remembered writes, mode switches |

- **Use a persistent volume.** Without one, a new container starts with nothing learned.
- **Run one instance per folder.** Several would overwrite each other's files. For more than one, use a database.
- **Protect the volume.** Known secrets are redacted, but recordings hold real response data from staging and are not encrypted.

### Several instances, with Postgres

Set `database` in the config, or `UNDERSTUB_DATABASE_URL`, to `postgres://user:password@host:5432/understub`. Everything is then kept in Postgres and shared: recordings, what was learned, outages, mode switches and remembered writes. When one instance finds a service down, the others switch over too. No volume is needed.

- **Setup:** give Understub a database of its own, owned by its user. It creates its table itself.
- **If the database is down,** live traffic carries on, and each instance works from its own copy. New recordings are saved once the database is back, but are lost if the instance stops before that.
- **Clean-up:** the newest `maxRecordings` for each service are kept.

### On Kubernetes

[`deploy/kubernetes.yaml`](deploy/kubernetes.yaml) runs two instances with health checks, and lists the steps. Point your site at `http://understub/orders` instead of the orders service.

`/__understub/health` is for health checks. It does not depend on the database or on your services.

## With Failstage

[Failstage](https://failstage.com) breaks healthy services on purpose to show what your pages do. Understub gives it steady responses in CI, so a real staging outage cannot spoil the result. [`examples/failstage`](examples/failstage) is a working setup.

- `npx understub failstage scenarios` turns outages that really happened into scenarios in `failstage.json`.
- `npx understub failstage coverage` lists endpoints that your pages use but Understub cannot stand in for yet.
- `optionalHints: true` tells Failstage which fields are really optional, for its `partial` failure.

## Settings

`understub init` writes a commented config covering the per-service settings. Global settings: `host`, `port`, `dataDir` (or `UNDERSTUB_DATA_DIR`), `database` (or `UNDERSTUB_DATABASE_URL`), `token`, `tlds`, `cors`, `allowLocalOrigins`, `redact`, `optionalHints`, `maxBodyBytes`, `maxRecordings`.

### Upgrading to 0.4.0

Exports always require a token, including on loopback. Use HTTPS for remote pulls with a token. Without control access, status shows only service names, modes and whether each is serving live or mock data. Configure a token to unlock details on a shared host. Target URLs must omit credentials, query strings and fragments. The new per-service controls above are opt-in. Use the same configuration on every replica.

### Upgrading from 0.3.0

Version 0.3.1 redacts mocked updates before remembering them and applies local redaction when learning from pulled recordings. It also preserves write preconditions and handles large gateway errors as outages. Upgrade all replicas together. Existing data and backups are not rewritten. If sensitive data was used, forget remembered changes on the status page, review database rows and backups, and rebuild affected recordings and shapes from trusted data. Rotate any credentials that were exposed.

## Good to know

- **Mocked writes are never sent to the service.** Later reads show them while it is mocked, and they are forgotten once live data is back or, without a database, Understub restarts. Set `writes: fake` to turn that off. A write that timed out may still have reached the real service.
- **Recordings are shared between users** of one Understub. If responses differ by tenant, user, country or language, [list what decides it](#if-responses-differ-by-user-country-or-language) under `vary`.
- **Secrets:** recordings omit request headers, request bodies and `set-cookie`. Remembered writes can retain individual request fields in memory and Postgres after redaction. Token-like fields are redacted by name and format. That is a best effort, so add your own under `redact`. Other response data is stored as is; do not point this at production.
- **The proxy has no login.** The token protects switching, detailed status and sharing. API responses remain accessible to anyone who can reach the proxy. It listens on localhost by default; keep a shared one on an internal network.
- Only JSON (and empty) responses are recorded. Integers above 2^53 lose precision when replayed.
- OpenAPI `$ref`s to other files are not supported; bundle the spec first.

## Develop

```sh
git clone https://github.com/understub/understub.git
cd understub && npm install
npm run demo     # a fake unreliable service to experiment with
```

`npm test`, `npm run typecheck`. The landing page is its own project in `site/` and deploys from `main`. Data lives in `.understub/` as readable JSON.

To release, run `npm version minor --no-git-tag-version`, set the same version in `compose.yaml` and `deploy/kubernetes.yaml`, and merge. GitHub Actions then publishes to npm and `ghcr.io/understub/understub`, and tags the release.

## License

[MIT](LICENSE)
