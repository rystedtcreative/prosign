# ProSign Firm Installation Runbook (for Your Firm's AI Agent)

This file is an installation runbook for **your firm's own AI agent** to deploy and configure your firm's self-hosted instance of ProSign on a server your firm controls.

## Ground Rules

- **Keep secrets out of git.** Generate all passwords, TOTP seeds, session secrets, HMAC secrets, SMTP credentials, and API keys into an untracked `.env` file with owner-only permissions (`chmod 600 .env`). Never write secret values into this repository, into `AGENTS.md`, or into any commit.
- **Keep client data out of git.** Never commit real proposals, client names, email addresses, audit exports, or SQLite files.
- **Keep legal copy out of the public repo.** Leave `config/consent.md` as the shipped placeholder until your firm's legal counsel provides reviewed disclosure wording mounted outside the repository (for example in `./local-config/consent.md`, which is gitignored). Never copy consent or agreement sentences from another product.
- **Human-in-the-loop sending rules.** The operator always sends the **first invite** from `/admin` in a browser. The HTTP API and MCP server cannot send a first invite or return a signing URL. Reminders via MCP require a preview step followed by explicit human confirmation after reviewing the signer name, email, and subject.

---

## Step 1: Obtain ProSign

Clone the public repository or download the published release archive onto your firm's server:

```bash
git clone <prosign-public-repo-url> prosign
cd prosign
```

Do not modify application source files during standard installation.

---

## Step 2: Create the Untracked `.env` File and Generate Secrets

Copy `.env.example` to `.env` and restrict permissions immediately:

```bash
cp .env.example .env
chmod 600 .env
```

Build the image and generate fresh, high-entropy secrets (bcrypt password hash, `ADMIN_TOTP_SECRET` + QR/URI, `SESSION_SECRET`, `HASH_SECRET`, and optional API keys) without requiring Node on the host:

```bash
docker compose build
docker compose run --rm --no-deps app node scripts/setup-secrets.js --org "Your Firm Name"
```

(If Node 24 is installed directly on the host, `node scripts/setup-secrets.js --org "Your Firm Name"` produces the same output.)

Paste the generated lines into your untracked `.env` file. Save the plain operator password in your firm's password manager and **import the printed `otpauth://` URI or terminal QR code into your authenticator app before your first login** (production enforces 2FA on first sign-in).

Required production variables in `.env` (ProSign refuses to boot if any are missing, malformed, still use placeholders, or still use development defaults such as `MAIL_MODE=capture`, localhost `APP_URL`, `ORG_NAME=Example Studio`, or `example.com` / `.example` mail identities):

- `NODE_ENV=production`
- `APP_URL` — your public HTTPS origin, e.g. `https://sign.yourfirm.com` (HTTPS enables `Secure` session cookies automatically; production refuses localhost, loopback, `example.com`, and `.example`)
- `ORG_NAME` — your firm's display name
- `ADMIN_PASSWORD` — single-quoted bcrypt hash (`'$2b$12$...'`) from `setup-secrets.js`
- `ADMIN_TOTP_SECRET` — Base32 TOTP secret from `setup-secrets.js`
- `SESSION_SECRET` — 64-char random hex (distinct from `HASH_SECRET`)
- `HASH_SECRET` — 64-char random hex (distinct from `SESSION_SECRET`)
- `MAIL_MODE=smtp`
- `MAIL_FROM` — e.g. `"Your Firm <proposals@yourfirm.com>"` (production refuses `example.com` / `.example` mail identities)
- `MAIL_NOTIFY` — internal operator email that receives signed-proposal alerts
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`

Optional firm setup: set `CHROME_PATH` to a non-Snap Chrome or Chromium binary if the firm wants cached executed PDFs. Browser print still works when `CHROME_PATH` is unset.

---

## Step 3: Set Firm Branding and Optional Config Overrides

Create `./local-config/` (gitignored) for firm-specific assets and mount them read-only using an untracked `docker-compose.override.yml` (also gitignored):

1. **Firm name and accent color:** Set `ORG_NAME` and optionally `ACCENT_COLOR` (single 6-digit hex color, e.g. `#1e3a5f`) in `.env`.
2. **Firm logo:** Place your firm's SVG or PNG logo in `./local-config/logo.svg`, mount it to `/app/config/brand/custom-logo.svg:ro`, and set `BRAND_LOGO_PATH=/app/config/brand/custom-logo.svg` in `.env`.
3. **Legal consent disclosure (`config/consent.md`):** Keep the shipped placeholder in `config/consent.md` untouched in the repository until your firm's counsel supplies approved text. When approved, place it in `./local-config/consent.md` and mount it read-only at `/app/config/consent.md:ro` (or set `CONSENT_FILE`).
4. **Payment plans (`config/plans.json`):** The shipped default offers only Pay in Full (`fee: 0, months: 0`). If your firm offers installments, create `./local-config/plans.json` based on `config/plans.example.json` with your firm's own fees and terms, and mount it read-only at `/app/config/plans.json:ro`.

---

## Step 4: Configure Reverse Proxy and Start with Docker Compose

ProSign binds to host loopback (`127.0.0.1:3000`) by default and expects TLS termination at your reverse proxy (Caddy, Nginx, or similar).

- When running ProSign in **Docker Compose** behind a same-host reverse proxy, set `TRUST_PROXY=loopback,uniquelocal` in `.env` so Express trusts the reverse proxy arriving over Docker's private bridge network and records real client IPs in the audit log.
- When running Node directly on the host behind a same-host reverse proxy, set `TRUST_PROXY=loopback`.
- Leave `TRUST_PROXY` empty if no trusted local reverse proxy sits in front of ProSign.

Start the stack with Docker Compose:

```bash
docker compose up -d
```

Verify the container is healthy:

```bash
curl -fsS http://127.0.0.1:3000/health
```

Expected response: `{"ok":true}`.

Verify file permissions on your host `.env` file (`chmod 600 .env`) and back up the Docker `/data` volume regularly using SQLite's online backup or while the container is stopped, encrypting backups before storing off-host.

---

## Step 5: Complete Operator Login and Verify Setup

1. Open `${APP_URL}/admin/login` in a browser.
2. Sign in with the operator password and a 6-digit code from the authenticator entry you imported in Step 2. (You can revisit `${APP_URL}/admin/totp-setup` anytime after signing in to display the QR code for another device or verify a code.)
3. Create a test draft in `/admin/proposals/new` using the Proposal Builder to verify branding, logo, and live preview rendering.

---

## Step 6: Connect Your Firm's AI Tool to the MCP Server (Optional)

ProSign ships a stdio MCP server at `mcp/server.js` that talks **only** to your firm's HTTP API. It has no access to SQLite, signature files, or admin sessions.

Configure your AI client on the operator's machine to launch:

- Command: `node /path/to/prosign/mcp/server.js`
- Environment variables (supplied by your local MCP client config — never commit or print them):
  - `SIGN_API_BASE` — your firm's ProSign URL, e.g. `https://sign.yourfirm.com`
  - `SIGN_API_KEY` — either `SIGN_API_KEY_READ` (read-only: list and get) or `SIGN_API_KEY_WRITE` (adds draft creation, mark lost, reopen, and preview-then-confirm remind)
  - `SIGN_API_SCOPE` — `read` or `write` (matching the key)

Operating rules when using MCP:

1. **First invite stays in `/admin`.** Drafts created via MCP always start in `draft` status; a human operator reviews the draft and sends the first invite from `/admin`.
2. **Remind requires human confirmation.** Call `prosign_remind_preview` first, show the human the signer name, email, and subject, and call `prosign_remind_confirm` only after the human explicitly confirms.
3. **Never print or log `SIGN_API_KEY`.**
