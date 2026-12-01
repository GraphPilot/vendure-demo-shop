# Deploying the demo shop (Docker Compose, Traefik, Postgres)

Target: a VPS with Docker and a running Traefik that attaches containers through labels on a
shared Docker network and issues Let's Encrypt certificates (for example Hostinger's "Docker
and Traefik" template on Ubuntu 24.04). Sized for 2 vCPU and 8 GB RAM.

## What runs

| Service          | Role                                                                                        | Memory limit |
| ---------------- | ------------------------------------------------------------------------------------------- | ------------ |
| `postgres`       | Postgres 17, data in volume `pgdata`, only on the internal `backend` network                | 1 GB         |
| `vendure-seed`   | One-shot on every `up`: seeds an empty database, otherwise exits immediately                | 2 GB         |
| `vendure-server` | Shop API, Admin API, dashboard (`/admin`), assets; the only service Traefik routes to       | 2 GB         |
| `vendure-worker` | Vendure job queue (search index and so on)                                                  | 1 GB         |
| `vendure-reset`  | Reset job, profile `reset`, started only by `deploy/reset.sh`                               | 2 GB         |

All Vendure services run the same image (`Dockerfile` in the repo root: server, worker and
dashboard build). Volumes: `pgdata` (database), `assets` (live asset files under `/assets`),
`seed` (the pristine snapshot: `vendure.pgdump` plus a copy of the asset files).

Routing on `PUBLIC_HOST`:

| Path | Access |
| --- | --- |
| `/shop-api`, `/assets`, `/graphiql`, `/`, `/health` | Public |
| `/admin` (dashboard), `/admin-api` | Public, but every operation needs the superadmin login |

There is no `/mailbox`: emails are generated and discarded (`transport: none`).

## Seed and reset

- The first `up` populates the database with Vendure's demo catalog (54 products), a test
  customer with one order, German and EUR on the default channel, and the `uk-channel` channel
  (GBP, en and de, the first 12 products at about 0.8 of their USD price). It then writes a
  `pg_dump` snapshot plus the asset files into the `seed` volume. This takes about a minute.
- Later `up`s find the database seeded and skip the seed.
- `deploy/reset.sh` stops server and worker, drops the schema, restores the snapshot and the
  asset files, and starts server and worker again (a few seconds of downtime).
- `deploy/reset.sh --fresh` re-populates from scratch and replaces the snapshot. Needed after
  changing `SUPERADMIN_USERNAME`/`SUPERADMIN_PASSWORD` or `DEFAULT_CHANNEL_TOKEN`, after a
  Vendure upgrade, or after changing the seed code.
- The tenant mode stays `readonly` by default, so the demo-mode protections (no deleting
  products, no changing collections or the superadmin) apply.

## DNS

One record for `PUBLIC_HOST` (for example `vendure-demo.graphpilot.io`): `A` to the VPS IPv4
address, plus `AAAA` if the VPS has IPv6. Let's Encrypt (HTTP or TLS challenge through Traefik)
needs it to resolve before the first start, otherwise the certificate request fails and
Traefik retries later.

## First deployment

1. Read the Traefik names on the server and note them for the env file:

   ```bash
   docker network ls                       # the network Traefik is on  -> TRAEFIK_NETWORK
   docker inspect <traefik-container> --format '{{json .Config.Cmd}}'
   # or the Traefik static config file:    entrypoint name (websecure?) -> TRAEFIK_ENTRYPOINT
   #                                        certificatesResolvers name   -> TRAEFIK_CERTRESOLVER
   ```

   Check whether Traefik already redirects HTTP to HTTPS globally. The labels here only define
   HTTPS routers.

   If Traefik runs with `network_mode: host` (the Hostinger "Docker with Traefik" template
   does), there is no Traefik network yet. Create one; Traefik reaches the server over it
   from the host:

   ```bash
   docker network create traefik
   ```

2. Copy the repo to the server (it is not pushed anywhere), without `node_modules`:

   ```bash
   rsync -az --exclude node_modules --exclude dist --exclude data-cache \
     --exclude 'vendure.sqlite*' --exclude static/assets \
     ./ user@vps:/opt/vendure-demo/
   ```

   The GraphPilot plugin is included as `vendor/graphpilot-vendure-plugin-*.tgz`.

3. Create the env file and fill it in (see the comments in it):

   ```bash
   cd /opt/vendure-demo
   cp deploy/env.example deploy/.env
   chmod 600 deploy/.env
   openssl rand -hex 24                    # POSTGRES_PASSWORD
   openssl rand -hex 32                    # COOKIE_SECRET
   ```

4. Build and start (the image builds on the server, a few minutes on 2 vCPU):

   ```bash
   docker compose -f deploy/compose.yaml --env-file deploy/.env up -d --build
   docker compose -f deploy/compose.yaml --env-file deploy/.env logs -f vendure-seed
   ```

   To save typing, `export COMPOSE_FILE=deploy/compose.yaml` and keep the env file next to it,
   or use the `dc` alias: `alias dc='docker compose -f deploy/compose.yaml --env-file deploy/.env'`.

5. Check:

   ```bash
   curl -s https://$PUBLIC_HOST/shop-api -H 'content-type: application/json' \
     -d '{"query":"{ products(options:{take:1}){ totalItems items{ name featuredAsset{ preview } } } }"}'
   curl -s "https://$PUBLIC_HOST/shop-api?vendure-token=uk-channel" -H 'content-type: application/json' \
     -d '{"query":"{ products(options:{take:1}){ totalItems items{ variants{ currencyCode } } } }"}'
   curl -sI https://$PUBLIC_HOST/admin/          # 200, the dashboard login page
   ```

   Expected: 54 products on the default channel, 12 in GBP on `uk-channel`, asset URLs on
   `https://$PUBLIC_HOST/assets/...` that load, and the dashboard login page. Log in to the
   dashboard at `https://$PUBLIC_HOST/admin` with the superadmin credentials.

## Operations

```bash
dc ps
dc logs -f vendure-server vendure-worker
dc logs vendure-server | grep GraphPilotPlugin     # log-only purge lines after dashboard edits
deploy/reset.sh                                    # reset to the snapshot
deploy/reset.sh --fresh                            # re-populate and replace the snapshot
```

Nightly reset (root crontab, `crontab -e`; the server clock is UTC, so 02:15 UTC is 03:15 in
Berlin in winter). Traefik answers `404` for the few seconds the server needs to become healthy
again after a reset:

```cron
15 2 * * * cd /opt/vendure-demo && deploy/reset.sh >> /var/log/vendure-demo-reset.log 2>&1
```

Update after code changes (sync the repo again, then):

```bash
dc up -d --build
deploy/reset.sh --fresh    # only if the seed, Vendure version or schema changed
```

Update the GraphPilot plugin: on the dev machine, `npm run vendor:plugin` (builds the plugin
worktree, packs it into `vendor/` and updates `package-lock.json`), commit, sync, `dc up -d --build`.

Postgres shell: `dc exec postgres psql -U vendure vendure`.

## GraphPilot plugin settings

`GRAPHPILOT_LOG_ONLY=true` (default) logs purges instead of sending them. To send them, set
`GRAPHPILOT_SERVICE_ID` and `GRAPHPILOT_API_KEY` and `GRAPHPILOT_LOG_ONLY=false`.
`GRAPHPILOT_SIGNING_KEY` turns on the origin guard in shadow mode (logs only);
`GRAPHPILOT_REQUIRE_SIGNATURE=true` enforces it. The image contains the committed
`graphpilot/` export, which the plugin's drift check compares against at startup.

## Security notes

- Everything on the host is public. The dashboard and the Admin API are protected only by the
  Vendure login, so the superadmin password must be long and random. Introspection and
  GraphiQL stay on (HardenPlugin `apiMode: "dev"`); the schema holds nothing secret.
- The email plugin uses the `none` transport, so there is no dev mailbox that would publish
  verification and password reset links. Storefront sign-ups cannot be verified by email.
- The superadmin is not `superadmin/superadmin`: the credentials come from the env file and are
  set at seed time.
- Postgres has no published port and sits on an `internal` Docker network without internet
  access. Only the Vendure containers can reach it.
- `deploy/.env` holds all secrets. It is git-ignored; keep it `chmod 600` on the server.
- The Shop API keeps introspection on (`HardenPlugin` in `dev` mode, query complexity limit
  4500), because the demo API is meant to be explored.
- Postgres 18 images keep data under `/var/lib/postgresql` instead of `/var/lib/postgresql/data`.
  Changing `PG_MAJOR` needs a dump and restore anyway; adjust the volume path at the same time.

## Local test (no Traefik)

```bash
cp deploy/env.example deploy/local.env       # git-ignored; set passwords
docker compose -f deploy/compose.yaml -f deploy/compose.local.yaml --env-file deploy/local.env up -d --build
curl -s http://localhost:3080/shop-api -H 'content-type: application/json' -d '{"query":"{ products { totalItems } }"}'
```

`compose.local.yaml` publishes the server on `127.0.0.1:3080` and sets
`VENDURE_BASE_URL=http://localhost:3080`.
