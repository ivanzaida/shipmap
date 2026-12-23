# Deploying Shipmap with Docker Compose

[`deploy/docker-compose.yml`](../deploy/docker-compose.yml) runs the whole
stack on one host: PostgreSQL, Redis, S3-compatible storage (RustFS), a
one-shot migration job, the API, the worker and Caddy, which terminates TLS,
serves the dashboard and proxies the API. It is an example to adapt, not the
only supported layout; [operations.md](operations.md) covers running and
upgrading Shipmap in general.

## What runs

| Service    | Image                 | Role                                                                            |
| ---------- | --------------------- | ------------------------------------------------------------------------------- |
| `web`      | `shipmap-web` (Caddy) | Only published service (80/443). Dashboard, `/v1` → API, storage host → RustFS. |
| `api`      | `shipmap-server`      | HTTP API on 3000 inside the network. `TRUST_PROXY=1` (Caddy is the one hop).    |
| `worker`   | `shipmap-server`      | Rollouts, artifact verification, webhooks, email, retention.                    |
| `migrate`  | `shipmap-server`      | Runs pending migrations, then exits; API and worker start after it.             |
| `postgres` | `postgres:17-alpine`  | Authoritative data. **Back up** the `postgres-data` volume.                     |
| `s3`       | `rustfs/rustfs`       | Artifact objects. **Back up** the `rustfs-data` volume.                         |
| `s3-init`  | `rustfs/rc`           | Creates the bucket once.                                                        |
| `redis`    | `redis:7-alpine`      | Rate-limit counters only (no persistence).                                      |

Both images come from the repository's [`Dockerfile`](../Dockerfile):
`--target server` (API, worker, migrations) and `--target web` (the built
dashboard in Caddy).

## Images

From v0.1.1 on, every release tag `vX.Y.Z` publishes both images for `linux/amd64` to GitHub's
container registry, once all CI jobs have passed and the whole stack has
started with them:

- `ghcr.io/ivanzaida/shipmap-server:X.Y.Z`
- `ghcr.io/ivanzaida/shipmap-web:X.Y.Z`

There is no `latest` tag: `SHIPMAP_IMAGE_TAG` in `deploy/.env` names the release
to run. While the packages are private, the host needs a GitHub token (classic)
with the `read:packages` scope:

```bash
docker login ghcr.io -u <github user>   # paste the token as the password
```

To build the images on the host instead (also for other architectures), keep
`SHIPMAP_IMAGE_TAG=local`, skip `pull` below and replace `--no-build` with
`--build`.

The workflow is `.github/workflows/images.yml`. Run it by hand with a tag to
publish the images of an existing release again; `scripts/smoke-images.sh <tag>`
runs its start-up check against local images.

## Two host names

Clients and the CLI upload and download artifacts with presigned URLs that
point at storage directly, and the host name is part of each URL's
signature. Storage therefore gets its own host name, proxied unchanged:

- `SHIPMAP_DOMAIN` (for example `shipmap.example.com`): dashboard and API.
  The SDK's `endpoint` and the CLI's `SHIPMAP_ENDPOINT` are
  `https://shipmap.example.com`.
- `SHIPMAP_STORAGE_DOMAIN` (for example `storage.shipmap.example.com`):
  artifact storage (`S3_PUBLIC_ENDPOINT`).

Point both DNS records at the host and open ports 80 and 443; Caddy obtains
and renews certificates.

## First start

```bash
cp deploy/.env.example deploy/.env
# Fill in every value: domains, SHIPMAP_IMAGE_TAG (for example 0.1.2), and
# generated POSTGRES_PASSWORD, S3_SECRET_ACCESS_KEY and JWT_ACCESS_SECRET.
docker compose -f deploy/docker-compose.yml --env-file deploy/.env pull
docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --no-build
docker compose -f deploy/docker-compose.yml --env-file deploy/.env ps
curl https://shipmap.example.com/readyz
```

Then create the first owner (once per database; it also becomes the first
instance administrator). The password is read only from the environment:

```bash
read -rs SHIPMAP_BOOTSTRAP_PASSWORD && export SHIPMAP_BOOTSTRAP_PASSWORD
docker compose -f deploy/docker-compose.yml --env-file deploy/.env run --rm \
  -e SHIPMAP_BOOTSTRAP_PASSWORD api node apps/api/dist/cli/bootstrap-owner.js \
  --email you@example.com --name "Your Name" --org-slug acme --org-name "Acme"
unset SHIPMAP_BOOTSTRAP_PASSWORD
```

Sign in at `https://shipmap.example.com`.

## Portainer

[`deploy/portainer-stack.yml`](../deploy/portainer-stack.yml) is the same stack
for a standalone Docker environment in Portainer (not Swarm) that already runs
Traefik. It needs no checkout, runs the published images only and publishes no
port: Traefik obtains the certificates and routes the dashboard, the API and
the storage host by labels.

1. Point both host names at the server. If the DNS provider offers a proxy
   (Cloudflare), turn it off for the storage host: it limits upload sizes.
2. While the packages are private, Portainer needs a login for `ghcr.io` under
   **Registries**: a GitHub user name and a token (classic) with
   `read:packages`.
3. **Stacks > Add stack > Web editor**: paste `portainer-stack.yml`.
4. **Environment variables > Advanced mode**: set these. A missing one stops
   the deployment and is named in the error.

   ```bash
   SHIPMAP_IMAGE_TAG=0.1.2
   SHIPMAP_DOMAIN=shipmap.example.com
   SHIPMAP_STORAGE_DOMAIN=storage.shipmap.example.com
   POSTGRES_PASSWORD=<generated>
   S3_SECRET_ACCESS_KEY=<generated>
   JWT_ACCESS_SECRET=<generated, at least 32 characters>
   ```

   Optional: `TRAEFIK_NETWORK` (default `traefik`), `TRAEFIK_ENTRYPOINT`
   (`websecure`), `TRAEFIK_CERT_RESOLVER` (`letsencrypt`), and any setting under
   [Other settings](#other-settings) or [Email](#email).

5. Deploy. `shipmap-migrate` and `shipmap-s3-init` finish and stay stopped; that
   is expected.
6. Create the first owner in the console of the `shipmap-api` container
   (`/bin/bash`):

   ```bash
   read -rs SHIPMAP_BOOTSTRAP_PASSWORD && export SHIPMAP_BOOTSTRAP_PASSWORD
   node apps/api/dist/cli/bootstrap-owner.js \
     --email you@example.com --name "Your Name" --org-slug acme --org-name "Acme"
   ```

To upgrade, back up the database, change `SHIPMAP_IMAGE_TAG` in the stack and
update it. Traefik closes requests that take longer than its entry point's
`respondingTimeouts.readTimeout` (60 seconds by default), so raise that for large
artifacts on slow connections.

## Email

Email is off until `SMTP_URL` and `MAIL_FROM` are set in `deploy/.env`
(`PUBLIC_URL` is set from `SHIPMAP_URL`). Without email, activation and
password-reset tokens are shown once in the dashboard instead (ADR 0012,
ADR 0022).

## Other settings

Every variable in `deploy/.env` reaches the API, the worker and the migration
job, so limits, retention and webhook settings from the repository's
[`.env.example`](../.env.example) can be added there. The compose file fixes
what its topology decides: `DATABASE_URL`, `REDIS_URL`, `S3_ENDPOINT`,
`S3_PUBLIC_ENDPOINT`, `PUBLIC_URL`, `CORS_ORIGINS` and `TRUST_PROXY`.

To use a managed bucket or database instead, remove `s3`/`s3-init` or
`postgres` and override the corresponding variables in the `x-server`
block.

## Upgrades

```bash
git pull   # or check out a tag
# Set SHIPMAP_IMAGE_TAG in deploy/.env to the new release, then:
docker compose -f deploy/docker-compose.yml --env-file deploy/.env pull
docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --no-build
```

`migrate` runs first and the API and worker start only if it succeeds;
migrations are transactional. Take a database backup before upgrading.

## Checked

The stack was built and run locally on 2026-12-18 (Docker Desktop, Compose
2.28, plain HTTP on port 8088 instead of TLS):

- migrations applied and the API reported ready (database, Redis, storage);
- the dashboard and its single-page-app fallback were served by Caddy;
- the first owner was bootstrapped inside the stack;
- the `shipmap` CLI created, uploaded (through the storage host name),
  published and rolled out a release, which the worker verified;
- the SDK example updated an installation from 1.0.0 to 2.0.0 through the
  stack, installing exactly the published bytes.

TLS with real certificates was not exercised.
