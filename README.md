# sliccy-ai

![A felt tree with five lit tree houses, each one a browser window](https://raw.githubusercontent.com/ai-ecoverse/sliccy-ai/main/docs/hero.webp)

The Cloudflare Worker behind `*.sliccy.ai` and `*.sliccy.now`. It serves SLICC 7 ("seven") from the R2 bucket `slicc-bios`, one origin per release, and runs the small services seven needs around it: branch publishing, the vault's hosting, installer URLs, the serve hub for public previews, an ntfy webhook gateway and Adobe Support.

- <https://seven.sliccy.ai/>: the `main` branch of [slicc-bios](https://github.com/ai-ecoverse/slicc-bios);
- `https://<branch>.sliccy.ai/`: every other slicc-bios branch. `feat/edge-hosting` becomes <https://feat-edge-hosting.sliccy.ai/>;
- <https://www.sliccy.ai/>: seven next to SLICC 6, for six's users to upgrade in place (see [Seven on www.sliccy.ai](#seven-on-wwwsliccyai)).

Each host is its own origin, so a branch gets its own storage and service worker and can't disturb `seven`. The same repository also deploys SLICC 6's own Worker, `slicc-tray-hub` (see [slicc-tray-hub from this repository](#slicc-tray-hub-from-this-repository)).

## How it works

[`src/router.js`](src/router.js) runs on `*.sliccy.ai/*`. A request to `https://<label>.sliccy.ai/<path>` gets the R2 object `seven/<path>` for `seven` and `branches/<label>/<path>` for a published branch. HTML is never cached; everything else is revalidated by ETag. Every answer names the worker version in `x-sliccy-ai-version`. An unpublished label is 404.

What you can rely on:
- **No one else can frame seven.** Seven and the branch previews only allow framing by themselves; service hosts allow none.
- **Six's services work same-origin.** Fonts and the tray hub's routes are passed through to `slicc-tray-hub` without cookies, so a seven page can link devices without CORS or ambient credentials.
- **Branches publish without a secret.** slicc-bios's builds publish through `/api/publish/*` with their GitHub Actions OIDC token, so no branch holds a credential that could overwrite `seven/`. The label comes from the token, never the URL, and `main`, `seven`, `www`, `vault` and every service host's label can't be published this way. Branch previews expire 30 days after their last push. The code is in [`src/publish.js`](src/publish.js).

**The vault:** `vault.sliccy.ai` serves [slicc-vault](https://github.com/ai-ecoverse/slicc-vault)'s production release, `vault-preview.sliccy.ai` the same release as a separate origin for seven's previews, and `vault-<branch>.sliccy.ai` its branches. Only seven's production origins (`seven.sliccy.ai`, `www.sliccy.ai`) may embed the production vault, because a preview runs unreviewed code. The preview vaults accept the recently published slicc-bios previews and `localhost`. Every vault answer is cross-origin isolated, and only slicc-vault's reviewed `main`, from its `production` environment, can publish the production vault. Why the vault has an origin of its own is in slicc-vault's [Why a separate origin](https://github.com/ai-ecoverse/slicc-vault#why-a-separate-origin).

**Installers:** `https://get.sliccy.ai/<tool>` is a short installer URL ([`src/get.js`](src/get.js)):

```sh
curl -fsSL https://get.sliccy.ai/slicc | sh              # macOS, Linux
irm https://get.sliccy.ai/slicc.ps1 | iex                # Windows PowerShell
```

| `<tool>` | Installs |
|---|---|
| `slicc` | [slicc-cli](https://github.com/ai-ecoverse/slicc-cli#install) |
| `jerk`, `mcpcat`, `open`, `slicc-capture`, `man`, `slicc-audio`, `jsh`, `serve` | that tool's latest release |
| `playwright-cli`, `curlwright` | that tool from [slicc-cdp](https://github.com/ai-ecoverse/slicc-cdp#install) |

<https://get.sliccy.ai/> lists every one-liner. A tool without a Windows installer yet says so and installs nothing.

**A WebSocket echo for tests:** `wss://echo.sliccy.ai/` sends every message back, so seven's tests have a public `wss://` target with a real certificate ([`src/echo.js`](src/echo.js)).

### The ntfy gateway

`https://ntfy.sliccy.ai/` receives webhooks at public URLs and delivers them to a seven over [ntfy](https://ntfy.sh)'s protocol, so the `ntfy` command, seven's `ntfy` (from [homescoop](https://github.com/ai-ecoverse/homescoop#packages)) and the ntfy phone apps work against it unchanged. It replaces SLICC 6's `webhook`. The code is in [`src/ntfy.js`](src/ntfy.js), [`src/home.js`](src/home.js) and [`src/hook.js`](src/hook.js).

1. A seven that leads a tray claims a **home** with `POST /api/home` and its controller token. It gets back an owner secret, the home's root credential.
2. The owner mints a **token** per consumer (the kernel, a phone, a device), each limited to subscribing, publishing or managing hooks, optionally to some topics and until a date.
3. A token with hook rights creates a **hook**, an unguessable `https://ntfy.sliccy.ai/hook/<id>` URL to give a webhook sender. Messages posted there arrive on the hook's topic.

What you can rely on:
- Topics are private to their home. Tokens are shown once and stored only as hashes; revoking one cuts off its streams at once.
- A hook with a secret checks GitHub, Stripe, Standard Webhooks, Slack and GitLab signatures before storing anything, and answers the usual verification handshakes (Meta, Microsoft Graph, Slack, [MCP Events](https://github.com/modelcontextprotocol/ext-events)). Headers that look like credentials are never stored.
- Messages are kept for 7 days. A home unused for 90 days is deleted.
- Prefer sending the token as `Authorization: Bearer`; ntfy's `?auth=` works but puts it in URLs and logs.

### OAuth client documents

- `https://mcpcat.sliccy.ai/oauth/client.json` is [mcpcat](https://github.com/ai-ecoverse/mcpcat#sign-in)'s OAuth client identity, so mcpcat needs no dynamic registration. It's in [`src/mcpcat.js`](src/mcpcat.js) and changes only through a reviewed PR here.
- `/oauth/client.json` on seven, www and each branch preview is SLICC's own, generated per origin by [`src/client.js`](src/client.js), so every seven has its own identity with an authorization server. Its only redirect is that origin's `/oauth/mcp-callback`.

## Stable Sliccy Mac download

<https://www.sliccy.ai/download/sliccy.dmg> always downloads the latest stable [Sliccy Mac app](https://github.com/ai-ecoverse/sliccy-app), which needs Apple silicon and macOS 26.0 or newer. It redirects to the DMG of sliccy-app's latest GitHub release, within a few minutes of publishing ([`src/download.js`](src/download.js)). If GitHub can't be reached, it answers 503 and links the [release page](https://github.com/ai-ecoverse/sliccy-app/releases/latest).

### Six's moved downloads

Three of six's download paths on `www.sliccy.ai` now redirect to SLICC 7:

| path | redirects to |
|---|---|
| `/download/slicc.dmg` (Sliccstart) | `https://www.sliccy.ai/download/sliccy.dmg` (Sliccy) |
| `/install-cli` | `https://get.sliccy.ai/slicc` |
| `/install-cli.ps1` | `https://get.sliccy.ai/slicc.ps1` |

A Mac that can't run Sliccy gets a DMG it can't open; that's intended. Every other six download stays six's.

## Seven on www.sliccy.ai

Seven shares `www.sliccy.ai` with SLICC 6 while six's users upgrade in place. Only seven's own paths are routed here; everything else on www stays six's.

| path | what it is |
|---|---|
| `/` | redirects to `/7/` (with a query, it's still six's UI) |
| `/7/` | seven's BIOS, the same release as `seven.sliccy.ai` |
| `/os/` | seven's UI, served by its service worker |
| `/7/tray`, `/7/api/serve/`, `/7/api/support/` | the tray hub, the serve hub and Support, same-origin |

`/7/` keeps working later, when `/` serves the BIOS itself, so bookmarks don't break. How the BIOS runs next to six is in slicc-bios's [What the service worker serves](https://github.com/ai-ecoverse/slicc-bios#what-the-service-worker-serves).

## Service hosts

A `*.sliccy.ai` label is a seven deployment (`seven` or a published branch), one of these, or unpublished:

| Label | What it is |
|---|---|
| `www`, and the bare `sliccy.ai` | SLICC 6 and the tray hub (`slicc-tray-hub`), plus seven's paths above |
| `vault`, `vault-preview`, `vault-<label>` | slicc-vault's production release, its preview vault and its branches |
| `get` | the installer URLs |
| `mcpcat` | mcpcat's OAuth client document |
| `echo` | a WebSocket echo for tests |
| `ntfy` | the ntfy webhook gateway |

**Adding a service host** takes three steps:
1. route it in `src/router.js`, before the seven routes;
2. reserve its label (or prefix) in `src/publish.js`, so no slicc-bios branch can publish to it;
3. add it to [slicc-browsers](https://github.com/ai-ecoverse/slicc-browsers#the-catalog)' catalog, so slicc-cli doesn't take it for seven.

## Previews on sliccy.now (the serve hub)

`serve` in seven and [slicc-serve](https://github.com/ai-ecoverse/slicc-serve#the-serve-hub)'s `scserve` publish a directory or a local server at a public `https://<label>.sliccy.now/` URL. This worker is their hub: it relays each visitor's request to the publisher, or serves a `--ttl` snapshot from R2 so the publisher can go offline. Nobody signs in and there are no quotas. The code is in [`src/serve.js`](src/serve.js), [`src/host.js`](src/host.js) and [`src/relay.js`](src/relay.js).

- A publisher creates a host once with `POST /api/serve/host` and keeps the secret it gets back. The API answers on `seven.sliccy.ai`, every branch host and `www.sliccy.ai/7/`, so seven's page reaches it same-origin.
- A preview URL is its own capability: anyone with it can visit, and nobody can guess one. Stopping a preview makes its URL 404 at once.
- Each preview keeps its cookies to itself, since the hub drops `Domain` from every `Set-Cookie`. A page's own script could still set a shared one, so a preview shouldn't trust a cookie it didn't set.
- Snapshots last up to 30 days and hold up to 1,000 files and 50 MiB.
- A bridged preview (`--bridge`) lets the publisher drive each visitor's tab, as six's `serve --bridge` did; see slicc-serve's [The bridge](https://github.com/ai-ecoverse/slicc-serve#the-bridge---bridge).
- SLICC 6's own previews keep working: their URLs go on to six's `slicc-preview` Worker unchanged.

### Full HTTP over the publisher's socket

The publisher holds one WebSocket to the hub, and each visitor's request reaches it as a stream over that socket. The hub behaves like an ordinary reverse proxy: every method, range requests, conditional requests and cookies reach the origin, which answers them itself. The visitor's IP address and Cloudflare's headers never reach a publisher, and the hub adds nothing to the origin's answer but `x-sliccy-ai-version`. Bodies stream with flow control, so a large download or a server-sent event stream works. Visitor WebSockets aren't relayed yet.

The protocol is defined by [`src/relay.js`](src/relay.js) and [`src/host.js`](src/host.js) and tested in [`test/integration/serve.test.mjs`](test/integration/serve.test.mjs); [`test/integration/publisher.mjs`](test/integration/publisher.mjs) is a working publisher. slicc-serve's README describes the publisher's side.

## Adobe Support

Seven's Support panel (from [slicc-spectrum](https://github.com/ai-ecoverse/slicc-spectrum)) reaches Adobe's Opspile support portal through `/api/support/*` on seven and branch hosts, and `/7/api/support/*` on www ([`src/support.js`](src/support.js)). The page sends the IMS token seven already signed in with; this worker adds the service credentials and never stores the token.

- Production seven uses the production portal; branch previews use a staging portal with credentials of their own, so unreviewed branch code can never reach production Support data.
- Only seven's own page can call it: same-origin only, no CORS, no cookies, and nothing is logged.
- It's configured with the secrets `SUPPORT_PORTAL_<PROFILE>`, `SUPPORT_ACCESS_ID_<PROFILE>` and `SUPPORT_ACCESS_SECRET_<PROFILE>` (`SEVEN` or `BRANCHES`), set with `wrangler secret put`. Without them, Support answers 503.

## slicc-tray-hub from this repository

SLICC 6's Worker, `slicc-tray-hub`, keeps serving `www.sliccy.ai/*` and `sliccy.ai/*` (the tray hub, Adobe sign-in's relay, fonts and six's UI) now that ai-ecoverse/slicc is archived. [`hub/`](hub/) deploys it from here under the same name, so nothing about it moves. What's deployed is a slicc release's built asset, pinned by hash in [`hub/vendor.json`](hub/vendor.json) and never committed. Secrets stay on Cloudflare, and six's feature flags can be overridden per environment.

| command | does |
|---|---|
| `npm run hub -- stage <tag>` | pins a slicc release and approves it for staging |
| `npm run hub -- approve production` | approves the staged release for production |
| `npm run hub -- check` | verifies the pinned files and boots them locally |
| `npm run hub -- status` | shows the pinned release and both approvals |
| `npm run probe:turn -- staging\|production` | checks by hand that the hub still hands out TURN credentials |

To put a slicc release live, run `stage <tag>` in a pull request, which deploys it to staging; then run `approve production` in a `fix(hub):` pull request, whose release deploys it. Each deploy prints its rollback command in the job summary; nothing rolls back by itself.

## Cloudflare spend monitor

[`spend.yml`](.github/workflows/spend.yml) estimates the whole account's Cloudflare cost each morning from the previous day's usage ([`scripts/spend.mjs`](scripts/spend.mjs)). Over `$3` a day it opens a `cloudflare-spend` issue, and closes it once spend is back under. Durable Objects that don't hibernate are the usual cause. It needs a read-only `CLOUDFLARE_API_TOKEN` (Account Analytics: Read), the variable `CLOUDFLARE_ACCOUNT_ID`, and optionally `CLOUDFLARE_SPEND_THRESHOLD_USD`.

## Develop

```sh
npm install
npm test
npm run lint
```

The integration tests in [`test/integration/`](test/integration/) are the spec: they run the worker in workerd through [Miniflare](https://github.com/cloudflare/workers-sdk/tree/main/packages/miniflare), with stand-ins for SLICC 6, the publisher, Opspile and wrangler. The post-deploy tests in [`test/integration/live/`](test/integration/live/) (`npm run test:live`) check a deployed version.

## CI, releases and deploys

CI runs [slicc-shared-web's pipeline](https://github.com/ai-ecoverse/slicc-shared-web#pipeline): lint and the integration tests on every pull request and in the merge queue, then a deploy and a Claude and a Codex review. On `main`, semantic-release tags and deploys `fix:` and `feat:` commits; `chore:`, `ci:`, `docs:` and `test:` don't release.

A pull request's version is deployed next to production at 0% of the traffic, tested, then removed, so production traffic never reaches a branch ([`scripts/deploy.mjs`](scripts/deploy.mjs)). To roll back a release, run `wrangler rollback <version> --name sliccy-ai`.

The deploy token can change every Worker on the account, so it's never a repository secret. It lives in the GitHub environments `production` (`main` only) and `staging`, and only the deploying jobs get it; forks never do.

## Rules

The Biome, lefthook, Renovate and CI configuration comes from [slicc-shared-web](https://github.com/ai-ecoverse/slicc-shared-web#rules-every-repo-follows):
- no comments;
- unit tests stay in the gitignored `test/unit/`, and lefthook requires full diff coverage of `src/` from them;
- integration tests run in CI, through the pipeline above.
