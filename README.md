# Dynamic DNS Updater

Keeps the DNS records of a domain hosted at IONOS pointed at your current public IP address, using the IONOS DNS API. Runs with Node.js or as a Docker container.

## Features

- Updates IPv4 (`A`) and IPv6 (`AAAA`) records, each can be turned off.
- Updates the domain and optionally a wildcard such as `*.example.com`.
- Creates missing records automatically and finds the DNS zone by itself.
- Compares with the records stored at IONOS: on start, when your IP changes, and every 15 minutes.
- Retries failed updates every minute until they succeed.
- A second IP lookup service is used if the first one is unavailable.

## Requirements

- An IONOS [API key](https://developer.hosting.ionos.com/) (format `publicprefix.secret`)
- A domain whose DNS is managed by IONOS
- Docker with Compose, **or** Node.js 18 or newer

## Configuration

Docker reads its settings from a `.env` file, Node.js from `config.json`.

### Docker: `.env`

```sh
cp .env.example .env
```

| Variable | Required | Description |
|---|---|---|
| `IONOS_API_KEY` | yes | IONOS API key |
| `DOMAIN_NAME` | yes | Domain or subdomain to update |
| `DOMAIN_WILDCARD` | no | Additional wildcard record, must belong to the same zone |
| `IPV4` | no | `true` (default) or `false`, updates the `A` records |
| `IPV6` | no | `true` (default) or `false`, updates the `AAAA` records |
| `TTL` | no | TTL of the records in seconds, default `300` |
| `ZONE_ID` | no | Only needed to override the automatic zone detection |
| `DRY_RUN` | no | `true` only logs what would change |

Environment variables also work with Node.js and take precedence over `config.json`. Node.js does not read `.env` by itself.

### Node.js: `config.json`

Create `config.json` from the example and fill in your values:

```sh
cp config.example.json config.json
```

```json
{
  "apiKey": "publicprefix.secret",
  "domainName": "example.com",
  "domainWildcard": "*.example.com",
  "ipv4": true,
  "ipv6": true,
  "ttl": 300
}
```

| Field | Required | Description |
|---|---|---|
| `apiKey` | yes | IONOS API key |
| `domainName` | yes | Domain or subdomain to update |
| `domainWildcard` | no | Additional wildcard record, must belong to the same zone |
| `ipv4` | | `true` to update the `A` records |
| `ipv6` | | `true` to update the `AAAA` records |
| `ttl` | no | TTL of the records in seconds, default `300` |
| `zoneId` | no | Only needed to override the automatic zone detection |

At least one of IPv4 and IPv6 must be enabled. The application never writes to `config.json`. The fields `ipv4RecordId` and `ipv6RecordId` from earlier versions are no longer used and can be removed.

> **Keep the API key private.** `.env` and `config.json` are listed in `.gitignore`. If your clone still tracks `config.json`, run `git rm --cached config.json` once.

## First run: dry run

A dry run reads your records and logs what would change, without changing anything.

Docker: `.env.example` starts with `DRY_RUN=true`. Run the following, check the log, then set `DRY_RUN=false` in `.env`:

```sh
docker compose up
```

Node.js (Linux shell):

```sh
DRY_RUN=true npm start
```

Node.js (PowerShell, set the variable first):

```powershell
$env:DRY_RUN = "true"
npm start
```

The variable stays set in that PowerShell window until you run `Remove-Item Env:DRY_RUN`.

**Existing records with the same name and type are overwritten.** Check the dry run output before you start for real.

## Docker image from GitHub

The workflow [`.github/workflows/docker.yml`](.github/workflows/docker.yml) lets GitHub build the image and publish it to the GitHub Container Registry (`ghcr.io`):

```
ghcr.io/yozouchan/dyndns_update
```

It is built for `linux/amd64` (PC, server) and `linux/arm64` (for example Raspberry Pi with a 64-bit system).

### Build it

| You do | GitHub publishes the tags |
|---|---|
| Push to `master` | `latest`, `sha-<commit>` |
| Push a version tag such as `v1.0.0` | `1.0.0`, `sha-<commit>` |
| **Actions** tab → **Docker image** → **Run workflow** (on `master`) | `latest`, `sha-<commit>` |
| Open a pull request | nothing, the image is only built as a test |

To release a version:

```sh
git tag v1.0.0
git push origin v1.0.0
```

The progress is shown in the **Actions** tab of the repository. No secrets have to be set up, the workflow uses the `GITHUB_TOKEN` that GitHub provides.

### Make the image downloadable

A new package can be private. To pull it without logging in, open the package on your GitHub profile (**Packages** → `dyndns_update` → **Package settings** → **Change visibility**) and set it to **Public**. The image contains no API key.

If it stays private, log in once on the target machine with a [personal access token (classic)](https://github.com/settings/tokens) that has the `read:packages` scope. The command asks for the token as password:

```sh
docker login ghcr.io -u YOUR_GITHUB_USERNAME
```

### Forks

In a fork, the workflow publishes to `ghcr.io/<your-name>/<repository>`. Change the `image:` line in `docker-compose.yml` to match. GitHub disables workflows in forks until you enable them in the **Actions** tab.

## Run with Docker

The target machine only needs two files in one folder: `docker-compose.yml` and `.env` (see [Configuration](#configuration)). No source code and no Node.js.

```sh
docker compose up -d             # start, downloads the image
docker compose logs -f           # watch the log
docker compose down              # stop
```

The container starts again after a reboot (`restart: unless-stopped`), as long as Docker itself starts on boot.

Update to the newest image:

```sh
docker compose pull
docker compose up -d
```

After changing `.env`, run `docker compose up -d` to recreate the container (`docker compose restart` does not read the file again).

### Build the image yourself

With the source code, build locally instead of downloading:

```sh
docker compose up -d --build
```

### Without Compose

```sh
docker run -d --name dyndns-update --restart unless-stopped --network host \
  --env-file .env ghcr.io/yozouchan/dyndns_update:latest
```

### IPv6 and Docker

IPv6 needs a Linux host and host networking, which `docker-compose.yml` already uses. With Docker Desktop (Windows, macOS) IPv6 is usually not available inside containers: set `IPV6=false` there, or run the application with Node.js.

## Run with Node.js

```sh
npm install
npm start
```

### Linux service

```sh
npm i node-service-linux
node service.js
systemctl status dyndnsupdate.service
```

## Troubleshooting

| Log message or symptom | Meaning |
|---|---|
| `returned 401` / `403` | The API key is wrong or was revoked |
| `No IONOS zone found` | The configured domain does not belong to a zone of this API key |
| `No public address for AAAA records` | The host or container has no IPv6 connection |
| `returned 400` when creating a record | Usually a conflicting record, for example a `CNAME` with the same name |
| Old IP is still returned shortly after an update | DNS caches keep the previous answer for up to the old TTL |

Notes on IPv6:

- The `AAAA` record gets the address of the machine that runs the updater. Unlike IPv4 behind a router, it does not reach other devices in your network.
- If IPv6 stops working for good, the old `AAAA` record stays at IONOS. Delete it there and disable IPv6, otherwise some clients keep trying the dead address.

## Contributing

Feel free to submit issues and pull requests. Contributions are always welcome!

## License

This project is licensed under the MIT License.
