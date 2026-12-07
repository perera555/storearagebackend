# STORLYTIC build worker and site router

These two processes run on the **hosting server (Linux VPS)**, never on Vercel:

| Process | Command | What it does |
| --- | --- | --- |
| Worker | `npm run worker` | Takes QUEUED deployments from Postgres, downloads the repository, runs install/build in a Docker container with limits, checks the result, and marks the deployment READY or FAILED. Logs are streamed to the database. |
| Router | `npm run router` | Serves every website by hostname: `<project>.<domain>` (production), `<alias>.<domain>` (each deployment, including previews), and verified custom domains. Static sites come from disk; Next.js/Node apps start in a container on first request. |

Customer code only ever runs inside containers with:
- `--cpus`, `--memory`, `--pids-limit` and a time limit
- `--cap-drop ALL` and `no-new-privileges`
- user 1000 (not root)
- no access to the worker's own environment

GitHub tokens never enter a container.

## 1. Server (Ubuntu 24.04, 4 GB RAM or more)

Quickest: `DEPLOY_BASE_DOMAIN=<domain> bash worker/deploy/setup.sh` as root. It installs everything below, plus the systemd services and the Caddyfile in `worker/deploy/`. Manual steps:

```bash
curl -fsSL https://get.docker.com | sh
# Node 22 or newer
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash - && sudo apt-get install -y nodejs
sudo apt-get install -y caddy
git clone https://github.com/perera555/storearagebackend /opt/storlytic && cd /opt/storlytic && npm ci
docker pull node:22-bookworm-slim && docker pull node:20-bookworm-slim
```

Optional, stronger isolation: install gVisor and set `DOCKER_RUNTIME=runsc`.

Block containers from reaching the server and cloud metadata:

```bash
iptables -I DOCKER-USER -d 169.254.169.254 -j DROP
```

## 2. Environment (`/opt/storlytic/.env`, mode 600)

```
DATABASE_URL=...               # the same database as the backend
SECRETS_ENCRYPTION_KEY=...     # the same value as the backend (decrypts environment variables)
GITHUB_APP_ID=...              # from the GitHub App
GITHUB_APP_PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----\n...\n-----END RSA PRIVATE KEY-----\n"
DEPLOY_BASE_DOMAIN=storlyticcloud.com
WORK_DIR=/var/lib/storlytic/work
SITES_DIR=/var/lib/storlytic/sites
WORKER_RUNNER=docker
BUILD_CPUS=1
BUILD_MEMORY=2g
BUILD_TIMEOUT_SEC=900
RUNTIME_MEMORY=512m
RUNTIME_CPUS=0.5
ROUTER_PORT=8080
```

Run both processes with systemd, for example `ExecStart=/usr/bin/npm run worker` and `WorkingDirectory=/opt/storlytic`. Run one worker per server; use `WORKER_CONCURRENCY` for parallel builds.

## 3. HTTPS: Caddy in front of the router

```
{
  on_demand_tls {
    ask http://127.0.0.1:8080/__storlytic/tls-check
  }
}
https:// {
  tls {
    on_demand
  }
  reverse_proxy 127.0.0.1:8080
}
```

Caddy gets a Let's Encrypt certificate only for hostnames the router confirms: project subdomains, deployment aliases and verified custom domains.

## 4. DNS (Cloudflare). Needs your approval.

| Record | Value |
| --- | --- |
| `*.storlyticcloud.com` A | the VPS IP (DNS only, grey cloud, so Caddy can issue certificates) |
| `cname.storlyticcloud.com` A | the VPS IP. Customers point their CNAME here. |

Backend env on Vercel:
- `DEPLOY_BASE_DOMAIN=storlyticcloud.com`
- `DEPLOY_CNAME_TARGET=cname.storlyticcloud.com`

## 5. GitHub App (github.com → Settings → Developer settings → GitHub Apps → New)

**General**
- **Name:** STORLYTIC Cloud
- **Homepage URL:** your user-app URL
- **Callback URL:** `https://<user-app>/dashboard/github/callback`
- **Request user authorization (OAuth) during installation:** ON. This is required: it proves that the installer owns the installation.
- **Setup URL:** same as the callback. Turn ON "Redirect on update".

**Webhook**
- **URL:** `https://<backend>/api/github/webhook`
- **Secret:** a long random string, which becomes `GITHUB_WEBHOOK_SECRET`

**Permissions and events**
- **Repository permissions:**
  - Contents: Read-only
  - Metadata: Read-only
- **Organization permissions:**
  - Members: Read-only. This lets STORLYTIC check that the person connecting an organization is one of its admins.
- **Account permissions:** none
- **Subscribe to events:**
  - Push
  - Repository (renames, transfers, deletions)
  - The "installation" and "installation_repositories" events are always sent to GitHub Apps; no setting is needed.

STORLYTIC never asks GitHub for write access. Each token it requests is limited to one repository with `contents: read`, or has `metadata: read` only when it lists repositories. Every webhook delivery is processed once: the `X-GitHub-Delivery` id is stored in the `GitHubDelivery` table.

**Who can install:** Any account

After creating the App:
1. Generate a private key.
2. Put these in the backend's Vercel env:
   - `GITHUB_APP_ID`
   - `GITHUB_APP_SLUG` (from the App URL)
   - `GITHUB_CLIENT_ID`
   - `GITHUB_CLIENT_SECRET`
   - `GITHUB_APP_PRIVATE_KEY`
   - `GITHUB_WEBHOOK_SECRET`
3. Put `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` on the VPS.

## Local development (Windows/macOS without Docker)

`WORKER_RUNNER=process WORKER_UNSAFE_LOCAL=1` runs commands directly, with **no isolation**. It refuses to start when `NODE_ENV=production`. Use it only with the dependency-free test sources in `worker/fixtures` (backend `ALLOW_LOCAL_SOURCES=1`).

Local URLs: `http://<name>.localhost:8080`. To run the end-to-end tests: `DEPLOY_TESTS=1 npm test`.
