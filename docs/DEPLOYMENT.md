# Deployment Guide

This guide walks a firm through running ProSign on a single Linux server (VPS or VM) with Docker Compose, automatic HTTPS, safe file permissions, optional Chrome PDF generation, and encrypted backups.

---

## 1. Prerequisites

- A Linux server with Docker Engine and Docker Compose v2.
- A domain or subdomain pointing to the server (for example `sign.yourfirm.com`).
- An SMTP account for transactional email (any standard SMTP provider).
- A reverse proxy on the host for TLS termination (Caddy or Nginx).

---

## 2. Prepare Configuration Outside Git

```bash
git clone <prosign-public-repo-url> /opt/prosign
cd /opt/prosign
cp .env.example .env
chmod 600 .env
```

Generate secrets (works with Docker alone — no host Node required):

```bash
docker compose build
docker compose run --rm --no-deps app node scripts/setup-secrets.js --org "Your Firm Name"
```

Edit `.env` and fill in:
- `NODE_ENV=production`
- `APP_URL=https://sign.yourfirm.com` (production refuses localhost, loopback, `example.com`, and `.example`)
- `TRUST_PROXY=loopback,uniquelocal` (when running ProSign in Docker Compose behind same-host Caddy/Nginx, so real signer IPs are preserved across Docker's private bridge network; use `TRUST_PROXY=loopback` if running Node directly on the host)
- `ORG_NAME="Your Firm Name"` (production refuses an empty name and the development placeholder `Example Studio`)
- `ADMIN_PASSWORD` (keep single quotes `'$2b$12$...'` in Docker Compose `.env`), `ADMIN_TOTP_SECRET`, `SESSION_SECRET`, `HASH_SECRET`
- `MAIL_MODE=smtp` (production refuses `MAIL_MODE=capture`), `MAIL_FROM`, `MAIL_NOTIFY`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`. Production also refuses `example.com` / `.example` mail identities.
- Optional: `SIGN_API_KEY_READ` and `SIGN_API_KEY_WRITE`

Save the plain operator password in your password manager and scan the terminal QR code (or import the `otpauth://` URI) printed by `setup-secrets.js` into your authenticator app before your first login.

---

## 3. Mount Firm-Specific Legal Disclosure, Plans, and Logo

Create `/opt/prosign/local-config/` (outside git):

```bash
mkdir -p /opt/prosign/local-config
cp config/consent.md local-config/consent.md
cp config/plans.json local-config/plans.json
# Place your firm logo at local-config/logo.svg (or .png)
```

Have legal counsel replace the placeholder text in `local-config/consent.md` and bump `version_id` in its frontmatter (e.g. `firm-v1`).

Create an untracked `docker-compose.override.yml`:

```yaml
services:
  app:
    volumes:
      - ./local-config/consent.md:/app/config/consent.md:ro
      - ./local-config/plans.json:/app/config/plans.json:ro
      - ./local-config/logo.svg:/app/config/brand/custom-logo.svg:ro
```

And set `BRAND_LOGO_PATH=/app/config/brand/custom-logo.svg` in `.env`.

---

## 4. Reverse Proxy & TLS

### Option A: Caddy (Automatic HTTPS)

```caddyfile
sign.yourfirm.com {
    reverse_proxy 127.0.0.1:3000
}
```

### Option B: Nginx

```nginx
server {
    listen 443 ssl http2;
    server_name sign.yourfirm.com;

    # Configure your TLS certificates here

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

---

## 5. Start and Verify

```bash
docker compose up -d
curl -fsS http://127.0.0.1:3000/health
```

Check file permissions:

```bash
chmod 600 /opt/prosign/.env
```

---

## 6. Optional: Server-Side Executed PDFs with System Chrome

ProSign always provides a clean print stylesheet (`window.print()`) with zero extra dependencies. If you also want downloadable, cached server-side PDFs at `/signed-pdf/:token`:

1. Install a **non-Snap** Chromium or Google Chrome binary (Snap Chromium is rejected because its sandbox breaks headless PDF output).
2. Run ProSign directly on the host with Node 24 (or extend the Dockerfile to install Chromium via `apt-get install -y chromium` on Debian slim) and set:
   ```env
   CHROME_PATH=/usr/bin/chromium
   ```

---

## 7. Backups of `/data`

Your entire ProSign state lives in `/data`:
- `/data/app.sqlite` (proposals, signers, reviewers, audit events, sessions)
- `/data/files/` (signature PNGs and cached executed PDFs)

### Online SQLite Backup (Zero Downtime)

```bash
BACKUP_DIR="/var/backups/prosign/$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

# Safe online SQLite snapshot using Node 24 built-in sqlite backup or sqlite3 CLI
docker compose exec -T app rm -f /data/backup-tmp.sqlite
docker compose exec -T app node -e "
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync('/data/app.sqlite');
  db.exec(\"VACUUM INTO '/data/backup-tmp.sqlite'\");
  db.close();
"
docker compose cp app:/data/backup-tmp.sqlite "$BACKUP_DIR/app.sqlite"
docker compose exec -T app rm -f /data/backup-tmp.sqlite
docker compose cp app:/data/files "$BACKUP_DIR/files"
chmod 600 "$BACKUP_DIR/app.sqlite"
```

Encrypt `$BACKUP_DIR` (for example with `age` or `gpg`) before copying it to off-host storage. Never store unencrypted backups in public buckets.
