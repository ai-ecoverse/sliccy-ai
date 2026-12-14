# sliccy-ai

The Cloudflare Worker behind `*.sliccy.ai` and `*.sliccy.now`. It serves SLICC 7 ("seven") from the R2 bucket `slicc-bios`, one origin per release, and runs the small services seven needs around it: branch publishing, the vault's hosting, installer URLs, the serve hub for public previews, an ntfy webhook gateway, Adobe Support and a few more.

- <https://seven.sliccy.ai/>: the `main` branch of [slicc-bios](https://github.com/ai-ecoverse/slicc-bios);
- `https://<branch>.sliccy.ai/`: every other slicc-bios branch. `feat/edge-hosting` becomes <https://feat-edge-hosting.sliccy.ai/>;
- <https://www.sliccy.ai/>: seven next to SLICC 6, for six's users to upgrade in place (see [Seven on www.sliccy.ai](#seven-on-wwwsliccyai)).

Each host is its own origin, so a branch gets its own OPFS and service worker and can't disturb `seven`. The same repository also deploys SLICC 6's own Worker, `slicc-tray-hub` (see [slicc-tray-hub from this repository](#slicc-tray-hub-from-this-repository)).

## How it works

[`src/router.js`](src/router.js) runs on `*.sliccy.ai/*`. For `https://<label>.sliccy.ai/<path>` it returns the R2 object `seven/<path>` for `seven` and `branches/<label>/<path>` for a published branch, `index.html` for directories, with ETags, `no-store` on HTML and `no-cache` on the rest, and `x-sliccy-ai-version` naming the worker version. Serving answers only GET and HEAD; an unpublished label is 404.

**Framing:** every answer for `seven` and the branch previews, whatever its status, sends `frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN`, so no other site can frame seven. Service hosts send `'none'` and `DENY`; the vault sends its own list.

**Six's services, same-origin:** `/fonts/*` and the tray hub's routes (`POST /tray`, `/controller/<token>`, `/join/<token>`, `/api/tray/<trayId>/…`) are passed through to `slicc-tray-hub` over the service binding `V6`, so a seven page can use them without CORS. Cookies are dropped both ways, answers are `no-store` and `no-referrer`, and a hub 3xx comes back as 200 with `x-tray-status` and `x-tray-location`, since a page can't read a redirect it doesn't follow.

**Publishing branches without a secret:** slicc-bios's `edge/publish.mjs` writes `main` to `seven/` and other branches to `branches/<label>/`. Branch builds and pull requests publish through `/api/publish/*` with their GitHub Actions OIDC token, so no branch holds a secret that could overwrite `seven/`:
- the token must be GitHub's (`aud` `https://sliccy.ai`), for `ai-ecoverse/slicc-bios` or `ai-ecoverse/slicc-vault`, from a branch push or a same-repository pull request in the `staging` environment;
- the label comes from the token, never the URL; `main`, `seven`, `www`, the service hosts' labels and `vault`/`vault-*` are refused, and a label another branch owns is 409;
- files are at most 100 MiB, with no `.`, `..` or empty path segments.

Everything under `branches/` expires 30 days after upload (R2 rule `branch-releases`); every push uploads all files again, so active branches stay up. The code is in [`src/publish.js`](src/publish.js).

**The vault:** `vault.sliccy.ai` serves [slicc-vault](https://github.com/ai-ecoverse/slicc-vault#documents-and-hosting)'s `main` release, `vault-preview.sliccy.ai` the same release as a separate origin for seven's previews, and `vault-<branch>.sliccy.ai` its branches. Only GET and HEAD of the vault's own files are answered. What users rely on:
- **The production vault** may be framed only by `https://seven.sliccy.ai` and `https://www.sliccy.ai`. A preview runs unreviewed code, so no preview may embed it.
- **`vault-preview` and the branch vaults** may be framed by the 48 most recently published slicc-bios branches (never `renovate-*`, merge-queue branches or `seven`) and `localhost`. `GET /embedders.json` answers the same list.
- Every vault answer sends a strict CSP, COEP, CORP, COOP, HSTS and `Origin-Agent-Cluster: ?1`; slicc-vault's README states the full header contract.
- Only a push to slicc-vault's `main` from its `production` environment publishes the production vault.

**Installers:** `https://get.sliccy.ai/<tool>` is a short installer URL ([`src/get.js`](src/get.js)):

```sh
curl -fsSL https://get.sliccy.ai/slicc | sh              # macOS, Linux
irm https://get.sliccy.ai/slicc.ps1 | iex                # Windows PowerShell
```

`<tool>` is `slicc`, `jerk`, `mcpcat`, `open`, `slicc-capture`, `man`, `slicc-audio`, `jsh` or `serve`, each a 302 to that repo's latest `install.sh`, or `playwright-cli` and `curlwright`, which run [slicc-cdp](https://github.com/ai-ecoverse/slicc-cdp#install)'s installer with `--only <tool>`. `/<tool>.ps1` runs the release's `install.ps1`, and fails cleanly if there is none yet. `/` lists every one-liner.

**A WebSocket echo for tests:** `wss://echo.sliccy.ai/` sends every message back, so seven's integration tests have a public `wss://` target with Cloudflare's real certificate. It allows 64 KiB a message, 256 messages and 60 s a connection ([`src/echo.js`](src/echo.js)).

### The ntfy gateway

`https://ntfy.sliccy.ai/` receives webhooks at public URLs and serves them to a seven's tray over [ntfy](https://ntfy.sh)'s subscribe protocol, so native `ntfy`, seven's `ntfy` ([homescoop](https://github.com/ai-ecoverse/homescoop#packages)'s `wasi-ntfy`) and the ntfy phone apps work against it unchanged. It replaces SLICC 6's `webhook`. The code is in [`src/ntfy.js`](src/ntfy.js) (the edge), [`src/home.js`](src/home.js) (the `NtfyHome` Durable Object) and [`src/hook.js`](src/hook.js) (signatures and handshakes).

- **A home per seven:** `POST /api/home` with `{ controllerToken }` creates a home only if `slicc-tray-hub` confirms that token leads its tray. The owner secret it returns is the home's root credential: it rebinds the home to a new tray (with that tray's controller token too), rotates, mints tokens and deletes the home. A home unused for 90 days is deleted.
- **Tokens:** one per consumer, with a `member`, `scopes` (`subscribe`, `publish`, `hooks`), optional `topics` and `expires`. A token is shown once and stored only as a hash; revoking it ends its streams at once, and a member's hooks go with its last token. Prefer `Authorization: Bearer` over ntfy's `?auth=`, which puts the token in URLs.
- **ntfy's protocol:** `/<topic>/json`, `/sse` and `/raw` to subscribe, `POST`/`PUT /<topic>` to publish, and `/v1/health`. Topics are private to their home.
- **Hooks:** `POST /api/hooks` gives an unguessable `https://ntfy.sliccy.ai/hook/<id>`. With a secret, it checks GitHub's, Stripe's, Standard Webhooks', Slack's or GitLab's signature before storing anything, and answers Meta's, Microsoft Graph's, Slack's and [MCP Events](https://github.com/modelcontextprotocol/ext-events)' verification handshakes. A secretless hook refuses MCP verification, so a leaked hook URL can't subscribe an MCP server. Credential-like headers are never stored.
- **Limits:** messages are kept 7 days, 1,000 per home; bodies over 48 KiB become attachments behind unguessable URLs. A home takes at most 300 messages a minute. Answers allow CORS from `*` and use no cookies.

### OAuth client documents

- `https://mcpcat.sliccy.ai/oauth/client.json` is [mcpcat](https://github.com/ai-ecoverse/mcpcat#sign-in)'s Client ID Metadata Document: a public native client with loopback redirects. It's in [`src/mcpcat.js`](src/mcpcat.js), so it changes only through a reviewed PR here.
- `/oauth/client.json` on seven, `www.sliccy.ai`, `www.sliccy.ai/7` and each published branch is SLICC's, generated per origin by [`src/client.js`](src/client.js): a public web client whose only redirect is that origin's `/oauth/mcp-callback`. It wins over a file a branch publishes at that path.

Both are `application/json`, cached an hour, with CORS from `*`, no cookies, and `frame-ancestors 'none'`.

## Stable Sliccy Mac download

`https://www.sliccy.ai/download/sliccy.dmg` is the version-independent download of the native [Sliccy Mac app](https://github.com/ai-ecoverse/sliccy-app), which needs Apple silicon and macOS 26.0 or newer. [`src/download.js`](src/download.js) answers **302** to the `Sliccy-X.Y.Z.dmg` of `ai-ecoverse/sliccy-app`'s latest stable release, within about six minutes of publishing; it never proxies the DMG. If GitHub can't be read, it answers **503** with `Retry-After: 60` and a `Link` to the [release page](https://github.com/ai-ecoverse/sliccy-app/releases/latest).

### Six's moved downloads

Three of six's paths on `www.sliccy.ai` now answer 302 to SLICC 7's equivalents, for GET and HEAD:

| path | 302 to |
|---|---|
| `/download/slicc.dmg` (Sliccstart) | `https://www.sliccy.ai/download/sliccy.dmg` (Sliccy) |
| `/install-cli` | `https://get.sliccy.ai/slicc` |
| `/install-cli.ps1` | `https://get.sliccy.ai/slicc.ps1` |

Lookalike paths, other methods and `/download/slicc-cli/*` still go to `slicc-tray-hub` unchanged. A Mac that can't run Sliccy gets a DMG it can't open; that's intended. To roll back, `wrangler rollback <the version before> --name sliccy-ai`.

## Seven on www.sliccy.ai

Seven shares `www.sliccy.ai` with SLICC 6 while six's users upgrade in place. Only seven's own paths have routes here, more specific than tray-hub's `www.sliccy.ai/*`; everything else on www stays six's.

- **`/`** answers 302 to `/7/` (`/?<query>`, six's UI, stays six's). The BIOS can't run at `/` because its relative paths there are six's.
- **`/7/<path>`** is R2's `seven/<path>`, exactly as `seven.sliccy.ai` serves it. `/7/sw.js` also gets `Service-Worker-Allowed: /`, so the service worker takes scope `/` and the UI lives at `/os/`.
- **`/os/*`** is answered by seven's service worker; a navigation that reaches the network gets a 302 to `/7/`, so it goes through the BIOS.
- **The tray hub, the serve hub and Support** are under `/7/` too (`/7/tray`, `/7/api/serve/*`, `/7/api/support/*`). Nothing is published on www.
- **The vault:** the production vault lets www embed it. Six's `/preview/` service worker could frame it in a browser not yet upgraded, but the vault's storage there stays empty until seven runs, and the upgrade removes `/preview/` first.

`/7/` keeps working after `/` serves the BIOS itself, since bookmarks and `/7/sw.js` must not move. What the BIOS does on www is in [slicc-bios](https://github.com/ai-ecoverse/slicc-bios#next-to-slicc-6-wwwsliccyai7).

## Service hosts

A `*.sliccy.ai` label is a seven deployment (`seven` or a published branch), one of these, or unpublished:

| Label | What it is |
|---|---|
| `www`, and the bare `sliccy.ai` | SLICC 6 and the tray hub (`slicc-tray-hub`); only seven's paths, the Sliccy DMG and six's moved downloads reach this worker |
| `vault`, `vault-preview`, `vault-<label>` | slicc-vault's production release, its preview vault and its branches |
| `get` | the installer URLs |
| `mcpcat` | mcpcat's OAuth client document |
| `echo` | a WebSocket echo for tests |
| `ntfy` | the ntfy webhook gateway |

**Adding a service host** takes three steps:
1. route it in `src/router.js`, before the seven routes;
2. reserve its label (or prefix) in `src/publish.js`, so no slicc-bios branch can publish to it;
3. add it to [slicc-browsers](https://github.com/ai-ecoverse/slicc-browsers#the-catalog)' catalog (`seven.excludedLabels`, or the prefix list), so slicc-cli doesn't take it for seven.

## Previews on sliccy.now (the serve hub)

`serve` in seven and [slicc-serve](https://github.com/ai-ecoverse/slicc-serve#the-serve-hub)'s `scserve` publish a directory or a local server at a public `https://<label>.sliccy.now/` URL. This worker is their hub: it holds the `*.sliccy.now/*` route, relays each visitor's HTTP request to the publisher's socket, and serves `--ttl` snapshots from R2. There is no sign-in and no quota; the bounds protect the hub and the visitor. The code is in [`src/serve.js`](src/serve.js) (the API and the edge), [`src/host.js`](src/host.js) (the `ServeHost` Durable Object) and [`src/relay.js`](src/relay.js) (headers, frames and the bridge).

- **Publishers:** `POST /api/serve/host` answers `{ hostId, secret }`; the secret is shown once, and every other call sends it as `Authorization: Bearer`. The API answers on `seven.sliccy.ai`, every branch host and `www.sliccy.ai/7/api/serve/`, so seven's page reaches it same-origin; it reads no cookies and sends no CORS. A host unused for 90 days is deleted.
- **Previews:** `POST /api/serve/host/<hostId>/previews` mints one (`entry`, `tag`, `bridge`, `maxTabs`, `quiet`, and `ttlMs` for a snapshot); `GET` lists them and `DELETE …/previews/<token>` stops one, whose URL is 404 at once. A live preview is served while its publisher's socket is open, and answers 502 while it isn't.
- **Labels are capabilities:** a label is `<hostId>-<32 random hex>`, unguessable. Every label in six's formats (they contain `--`) goes on to six's `slicc-preview` Worker over `V6_PREVIEW`, byte for byte, so six's previews keep working.
- **Cookies stay with their preview:** `sliccy.now` isn't on the Public Suffix List, so the hub drops the `Domain` attribute from every `Set-Cookie`. A page's script could still set a domain cookie, so a preview shouldn't trust a cookie it didn't set.

### Full HTTP over the publisher's socket

The publisher holds one WebSocket, `GET /api/serve/host/<hostId>/ws`, with the secret as `Authorization: Bearer` or as the subprotocol `bearer.<secret>` next to `slicc-serve.v1`. A new socket replaces the old one (close 4000). Each visitor request becomes a stream of JSON frames (`http.request`, `http.response`, `http.ack`, `http.cancel`, …) and binary body frames, with 1 MiB of flow-control window a stream, so neither side buffers more however large or long a body is.

The hub is a plain reverse proxy: every method, `Range`, conditional requests and cookies reach the origin, which answers them itself. It strips hop-by-hop headers and every Cloudflare or proxy header, so the visitor's address never reaches a publisher, and adds nothing to the origin's answer but `x-sliccy-ai-version`. Bounds: request bodies up to 100 MiB, the response must start within 30 s (else 504), and a host has at most 256 open streams. Visitor WebSockets aren't relayed yet (501).

The wire format is in [`src/relay.js`](src/relay.js) and [`src/host.js`](src/host.js); [`test/integration/publisher.mjs`](test/integration/publisher.mjs) is a working publisher, and slicc-serve's README describes the publisher's side.

### Snapshots (`--ttl`)

A snapshot is minted with `ttlMs` (at most 30 days), filled with `PUT …/previews/<token>/files/<path>` and published with `POST …/finalize`, after which the publisher can go offline. Limits are six's: 25 MiB a file, 1,000 files and 50 MiB in all. An unfinished snapshot is deleted after an hour. Files live in the R2 bucket `sliccy-now-basic-storage` under `serve/<hostId>/` and are served with their type, ETag and range support.

### The bridge on sliccy.now

A bridged live preview (`bridge: true`) makes each visitor's tab drivable by the publisher, as six's `serve --bridge` did: the hub injects `@ai-ecoverse/slicc-serve-bridge`'s bootstrap into HTML answers, holds each tab's socket (at most `maxTabs`), and relays CDP requests and `emit` events over the publisher's socket. See [slicc-serve's bridge](https://github.com/ai-ecoverse/slicc-serve#the-bridge---bridge).

### Rolling back the route

The route is `*.sliccy.now/*`, id `52e942a4b9924600b9c482245b55fa91`, zone `46d6506442b8be4e4840520ed22961d3`. To give it back, reassign it to `slicc-preview` in Cloudflare (it keeps its id), and six's previews are served by `slicc-preview` directly again. Releases then fail at the route step until a pull request removes the route from `wrangler.json`. To go forward again, reassign the route, then restore the line.

## Adobe Support

Seven's Support panel ([slicc-spectrum](https://github.com/ai-ecoverse/slicc-spectrum)'s `support` port) reaches Opspile's portal integration API through this worker, which adds the service credentials ([`src/support.js`](src/support.js)). Seven signs in with Adobe IMS itself; this worker never mints, stores or refreshes a token.

- **Where:** `/api/support/*` on `seven.sliccy.ai` and published branch hosts, and `/7/api/support/*` on www. www's own `/api/support/*` stays six's.
- **Two profiles:** `seven` (seven and www) uses the production portal and service token; `branches` uses the staging portal with its own token, so unreviewed branch code can never reach production Support data. Both accept production IMS tokens from `experience-catalyst-prod`.
- **A fixed map** of Opspile's thread operations (list, create, read, reply, mark read, changes), each validated before anything is sent. Only the user's bearer token, the profile's Access service token and an `Idempotency-Key` go upstream, with no cookies, no redirects and a 15 s timeout. The calls and checks are in `src/support.js` and `support.test.mjs`.
- **Same origin only:** every call needs `Sec-Fetch-Site: same-origin`; there's no CORS, no cookies, and nothing is logged.
- **Enrollment:** `GET /api/support/threads?limit=1` is 200 when enrolled, 403 `not_enrolled` (possibly with the access request's state) when not, and 401 when the person must sign in again.
- **Configuration:** the secrets `SUPPORT_PORTAL_<PROFILE>`, `SUPPORT_ACCESS_ID_<PROFILE>` and `SUPPORT_ACCESS_SECRET_<PROFILE>` (`SEVEN` or `BRANCHES`), set with `wrangler secret put`. Without them a profile answers 503 `unavailable`.
- **On www,** SLICC 6's pages share the origin and could see seven's IMS token; `/7/api/support/*` adds no exposure beyond seven's sign-in.

## slicc-tray-hub from this repository

SLICC 6's Worker, `slicc-tray-hub`, keeps serving `www.sliccy.ai/*` and `sliccy.ai/*` (the tray hub, IMS's relay at `/auth/callback`, `/fonts` and six's UI) now that ai-ecoverse/slicc is archived. [`hub/`](hub/) deploys it from here under the same script name, so its Durable Objects, routes and bindings stay put.

- **What's deployed** is a slicc release's `slicc-tray-hub-<version>.tgz`, exactly as built and checked against its `SHA256SUMS`. It isn't in git; [`hub/vendor.json`](hub/vendor.json) pins it and [`hub/wrangler.json`](hub/wrangler.json) is its config.
- **Secrets** stay on Cloudflare; nothing here reads or sets one.
- **`FEATURE_FLAGS`**, six's kill switch, lives here: each environment takes the release's value unless `hub/vendor.json` records an override.
- **Deploys are off** until [`hub/deploy.json`](hub/deploy.json) approves a digest. A pull request that changes the `staging` approval deploys `slicc-tray-hub-staging`; a release that changes the `production` approval deploys `slicc-tray-hub`, only for the digest staging runs. Each deploy writes the rollback command into the job summary and smoke-tests the hub. Nothing rolls back by itself.

`npm run hub -- <command>` ([`scripts/hub.mjs`](scripts/hub.mjs)) runs `vendor <tag>`, `fetch`, `check`, `flag`, `approve`, `stage <tag>` and `status`. To put a slicc release live: `npm run hub -- stage <tag>` in a pull request, which stages it; then `npm run hub -- approve production` in a `fix(hub):` pull request, whose release deploys it.

**Rolling back:** `wrangler rollback <version> --name slicc-tray-hub --message "<why>"`, to the version the job summary named.

**Checking TURN by hand:** `npm run probe:turn -- staging|production|<origin>` ([`scripts/turn-probe.mjs`](scripts/turn-probe.mjs)) checks that the hub still hands out working TURN credentials, without printing them. Nothing runs it automatically.

## Cloudflare spend monitor

[`spend.yml`](.github/workflows/spend.yml) is a daily tripwire for Cloudflare overspend on the whole account. At 06:30 UTC, [`scripts/spend.mjs`](scripts/spend.mjs) estimates the previous UTC day's cost from three meters at Workers Paid rates (Durable Objects duration, Durable Objects requests, Workers requests), after their free allocations. Over the threshold (`$3` a day by default) it opens or comments on a `cloudflare-spend` issue, and closes it once spend is back under. It's an estimate, not the bill. Durable Objects duration is the usual culprit: look for WebSockets that don't hibernate, or alarm loops.

It needs a repository secret `CLOUDFLARE_API_TOKEN` with **Account Analytics: Read** and nothing else, a variable `CLOUDFLARE_ACCOUNT_ID`, and optionally `CLOUDFLARE_SPEND_THRESHOLD_USD`. Run it by hand from Actions with `threshold_usd` or `dry_run`.

## Develop

```sh
npm install
npm test
npm run lint
```

`npm test` runs the worker in workerd through [Miniflare](https://github.com/cloudflare/workers-sdk/tree/main/packages/miniflare) against a local R2 bucket, with `wrangler.json`'s bindings. The tests in [`test/integration/`](test/integration/) use stand-ins for everything outside: a fake publisher for the serve hub, a stand-in `slicc-tray-hub` and `slicc-preview`, a fake Opspile portal, a stand-in wrangler and git repository for the deploy script, and release assets built on the spot for the hub.

## CI, releases and deploys

CI is [`ci.yml`](.github/workflows/ci.yml), which runs [slicc-shared-web's pipeline](https://github.com/ai-ecoverse/slicc-shared-web#pipeline):
- **Everywhere:** `npm run lint`.
- **Pull requests and the merge queue:** `npm test`. `ci / integration` and `ci / review` are the checks to require.
- **Pull requests:** the branch's post-deploy tests, then a Claude and a Codex review.
- **`main`:** semantic-release tags `vX.Y.Z` and writes a GitHub release; nothing goes to npm. `fix:` and `feat:` release and deploy; `chore:`, `ci:`, `docs:` and `test:` don't.

[`scripts/deploy.mjs`](scripts/deploy.mjs) does both deploys:
- **A release** runs `wrangler deploy`, tagged with the release, then the post-deploy tests, then `slicc-tray-hub` if the release approves it.
- **A pull request** adds its version to the live deployment at **0%** of traffic, runs the post-deploy tests against it, then puts the stable version back at 100% alone, even if the tests fail, so production traffic never reaches a branch. The script fixes the stable version before writing anything and refuses to switch what it can't account for. Fork pull requests, and ones adding a Durable Object migration, skip the deploy.

The post-deploy tests in [`test/integration/live/`](test/integration/live/) (`npm run test:live`) reach the version under test with `Cloudflare-Workers-Version-Overrides`, and retry answers from another version, since the edge can lag behind a new deployment. Checks that need routes or Durable Objects on the new version run only after a release.

**The deploy token** can change every Worker on the account, so it is never a repository secret. It needs Workers Scripts Write, and Workers Routes Write and Zone Read on `sliccy.ai` and `sliccy.now`, and lives in two GitHub environments, handed only to the deploying jobs as `SLICCY_AI_DEPLOY_TOKEN`:
- **`production`** (`main` only), as `PIPELINE_RELEASE_SECRET_1`;
- **`staging`** (all branches, no reviewers), as `PIPELINE_DEPLOY_SECRET_1`. Anyone who can push a branch here can use it; forks never get it.

The repository secret `CLOUDFLARE_API_TOKEN` is the spend monitor's read-only token.

## Rules

The Biome, lefthook, Renovate and CI configuration comes from [slicc-shared-web](https://github.com/ai-ecoverse/slicc-shared-web#rules-every-repo-follows):
- no comments;
- unit tests stay in the gitignored `test/unit/`, and lefthook requires full diff coverage of `src/` from them;
- integration tests run in CI, through the pipeline above.
