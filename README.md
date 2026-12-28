![ProSign. Let clients choose. Then let them sign.](docs/brand/banner-let-clients-choose.svg)

# ProSign

**Self-hosted proposal authoring and electronic signing for a single firm.**

ProSign is for a studio, consultancy, or small advisory that sends proposals where the client's **option selections** and **payment plan choice** belong inside the signed agreement itself—on a server the firm owns, with a verifiable audit trail and an agent-safe API/MCP server.

> **Not legal advice.** ProSign ships with obvious placeholder legal disclosure text in `config/consent.md`. Have your firm's counsel replace it outside the repository before using ProSign for binding agreements. See [THREAT_MODEL.md](THREAT_MODEL.md) for security boundaries and what ProSign is not. Report suspected vulnerabilities privately via [SECURITY.md](SECURITY.md).

---

## What ProSign Is (and Is Not)

**ProSign is:**
- Single-firm, single-operator, self-hosted (one Node 24 process, one SQLite file via built-in `node:sqlite`, local disk storage, and standard SMTP).
- **Proposal-native:** Build proposals in the admin visual builder (or ProSign block markup), send personal links, let the client toggle option cards and pick a payment plan (computed strictly server-side), draw a signature, accept two explicit consent gates, and seal the frozen record with an HMAC-SHA256 evidence digest and audit log.

![Signer invite page with option cards and a server-computed selected total](docs/screenshots/signer-invite.png)

*Client invite page for the seeded Example Studio proposal, with selectable options and payment plan.*

- **Agent-safe by design:** Includes a Bearer HTTP API and stdio MCP server that can list/get proposals, create **drafts only**, mark lost/reopen, and send reminders **only after a two-step preview + human confirmation**. Neither the API nor MCP can ever send a first invite or mint/read signing URLs.

**ProSign is NOT:**
- A DocuSign, Dropbox Sign, or Adobe Sign clone (no multi-party routing workflows, no identity proofing, no qualified/advanced electronic signatures, no third-party witness or SOC report).
- A PDF upload/signing server (use DocuSeal or Documenso if you want to upload arbitrary PDFs and drag signature fields onto them).
- A payment processor (no Stripe, ACH, card capture, or invoicing; the payment plan is a recorded agreement choice, not a charge).
- Multi-tenant SaaS or hosted signing for other firms.

---

## Key Features

- **Visual Proposal Builder + Advanced Markup:** Author drafts using structured form sections (hero, sections, text, callouts, deliverables, timeline, selectable option cards, pricing tables, agreement terms, payment plan picker, signature block) with live server-escaped preview, or switch seamlessly to the Advanced Markup editor. Both round-trip the exact same document.

![Proposal builder with live preview and computed selected total](docs/screenshots/proposal-builder.png)

*Visual builder for the seeded Ada Example draft, with live preview Selected Total `$4,500 + Monthly Maintenance Plan ($350/mo)`.*

- **Document Freezing:** The proposal markup and rendered HTML are frozen with a SHA-256 hash when the first invite is sent. Editing a sent/viewed/signed proposal returns `409 Conflict` — duplicate into a new draft to make revisions.
- **Hash-Only Capability Links & Automatic Rotation:** Invite, review, remind-confirm, and executed-PDF tokens are 256-bit random values stored strictly as SHA-256 hashes. Every reminder mints a fresh invite token and immediately invalidates the old link. Executed-PDF links can be rotated on demand.
- **Server-Computed Options & Payment Plans:** Option totals and installment math (`config/plans.json`) are always recomputed on the server from the frozen markup—browser-submitted amounts are ignored.
- **E-Sign Audit Trail & Tamper-Evident HMAC:** Records UTC timestamps, IP (honoring opt-in `TRUST_PROXY`), User-Agent, consent version + SHA-256, frozen HTML SHA-256, signature PNG SHA-256, selected options, and server-computed plan in an HMAC-SHA256 digest verifiable from `/admin`.

![Executed signed proposal with signed banner](docs/screenshots/signed-proposal.png)

*Signed copy of the seeded Quarterly Advisory Retainer after Ada Example executed it.*

![Admin signed proposal detail with evidence HMAC](docs/screenshots/admin-signed.png)

*Admin detail for the signed proposal, including selected total and evidence HMAC.*

- **Read-Only Reviewer Links:** Share proposals with stakeholders who can read but cannot select options or sign.

![Read-only reviewer view of a proposal](docs/screenshots/reviewer-view.png)

*Read-only review copy shared with Riley Reviewer; signing is disabled on this link.*

- **Pipeline Management:** Track `draft`, `sent`, `viewed`, `signed`, `expired`, and `lost` (with 5 structured reasons + reopen). Lost proposals can still be signed (clearing lost state and logging `lost_cleared_on_sign`). Draft-only delete protects sent/signed records.

![Admin proposal list with signed and viewed proposals](docs/screenshots/admin-proposals.png)

*Operator pipeline list for Example Studio, showing signed and viewed seed proposals.*

- **Print & Optional Server-Side PDF:** Clean `@media print` stylesheet works everywhere with zero browser dependencies. Set `CHROME_PATH` to a non-Snap Chrome/Chromium binary to enable cached, rotatable executed PDFs at `/signed-pdf/:token`.
- **Operator Security:** bcrypt password + RFC 6238 TOTP with replay protection, SQLite-backed sessions (persist across restarts), strict CSRF tokens on every admin action, fail-closed SQLite rate limits, and strict CSP (`default-src 'self'`).

---

## Quickstart (Self-Hosting with Docker Compose)

1. **Clone and configure environment:**
   ```bash
   git clone <repo-url> prosign
   cd prosign
   cp .env.example .env
   chmod 600 .env
   ```

2. **Build image and generate strong secrets:**
   ```bash
   docker compose build
   docker compose run --rm --no-deps app node scripts/setup-secrets.js --org "Your Firm Name"
   ```
   Copy the generated values into `.env` (keeping single quotes around `ADMIN_PASSWORD='$2b$12$...'`), scan the printed terminal QR code (or import the `otpauth://` URI) into your authenticator app **before your first login**, and fill in `NODE_ENV=production`, `APP_URL` (your real public origin, not localhost or an example domain), `ORG_NAME` (your firm name, not `Example Studio`), `TRUST_PROXY=loopback,uniquelocal`, `MAIL_MODE=smtp`, `MAIL_FROM`, `MAIL_NOTIFY`, and your `SMTP_*` settings. Production refuses to boot with capture mail, localhost/example URLs, or example mail identities.

3. **Start ProSign:**
   ```bash
   docker compose up -d
   curl -fsS http://127.0.0.1:3000/health
   ```

4. **Sign in:**
   Open `https://your-domain/admin/login`, sign in with your password and 6-digit authenticator code, and create your first proposal draft! (You can revisit `/admin/totp-setup` anytime after signing in to display the QR code for a backup device.)

![Operator sign-in screen](docs/screenshots/admin-login.png)

*Operator sign-in for the Example Studio local instance.*

> **Setting up with your firm's AI agent?** Point your agent at [AGENTS.md](AGENTS.md) — it is a dedicated runbook solely for installing and configuring your firm's ProSign server.

See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for reverse proxy configs (Caddy / Nginx), `TRUST_PROXY` settings, file permissions, Chrome PDF setup, and SQLite backup commands.

---

## Local Development (Without Docker)

Requires **Node.js 24+** (uses built-in `node:sqlite`).

```bash
npm install
cp .env.example .env
# Generate secrets and set MAIL_MODE=capture, NODE_ENV=development, and DATA_DIR=./data in .env
# Optional: set CHROME_PATH to a non-Snap Chrome/Chromium binary to enable executed PDFs
node scripts/setup-secrets.js --org "Example Studio"
# Seed fake "Example Studio / Ada Example" data (development only)
npm run seed
# Start server
npm run dev
```

`.env.example` defaults `DATA_DIR=/data` for Docker. For local development without Docker, set `DATA_DIR=./data` so SQLite, signatures, and captured mail stay in the project folder. Set `CHROME_PATH` (for example `/usr/bin/google-chrome` or `/usr/bin/chromium`) when you want server-side executed PDFs.

In `MAIL_MODE=capture`, no real emails are sent — messages are appended as JSONL records in `./data/mail/captured-mail.jsonl`. After signing in, open `/admin/captured-mail` to read those messages in the browser. The capture viewer is available only when `MAIL_MODE=capture` and `NODE_ENV` is not `production`. You can also start Mailpit with `docker compose --profile dev up -d` (set `SMTP_HOST=127.0.0.1` when running `npm run dev` on the host, or `SMTP_HOST=mailpit` when running `app` inside Docker Compose, with `SMTP_PORT=1025`).

![Captured mail viewer with invite links redacted](docs/screenshots/captured-mail.png)

*Local captured-mail inbox for Example Studio; personal links are redacted in this screenshot.*

---

## Proposal Markup Grammar

Proposals authored in the visual builder or via API use ProSign's escaped block syntax (`[name attr="value"] ... [/name]`). Unknown blocks are skipped and warned, never rendered as HTML. Raw HTML is always escaped.

| Block | Attributes | Inner Content |
|---|---|---|
| `hero` | `title`, `client`, `date` | None (`client` populates the proposal list client name) |
| `section` | `heading` | Optional nested blocks or paragraphs |
| `text`, `cta`, `agreement` | `heading` (optional on `agreement`) | Paragraphs split on blank lines (`**bold**`, `*italic*`, `[label](https://...)`) |
| `deliverables` | `heading` (optional) | Bullet lines starting with `- ` |
| `timeline` | `heading` (optional) | Lines `- Phase label \| Duration` |
| `options` | `heading` (optional) | Chunks starting with `:: Name \| price \| tags` (`featured` badge; `optional`, `monthly`, `yearly`, `annual` excluded from default headline sum) |
| `pricing` | `heading` (optional) | Lines `Label \| Amount`, with `---` before the total row (overrides options sum as headline amount) |
| `paymentplan` | None | Renders plans from `config/plans.json` |
| `signature` | `label` | Renders consent disclosure, typed name, signature pad, and two consent boxes |

---

## Bearer HTTP API (`/api/v1`)

Set `SIGN_API_KEY_READ` and/or `SIGN_API_KEY_WRITE` in `.env`. Keys are compared by SHA-256 hash using constant-time comparison and are never logged.

| Endpoint | Scope | Purpose |
|---|---|---|
| `GET /api/v1/proposals` | `read` | List proposals (latest signer only). Mutually exclusive filters: `open`, `no_reply`, `unsigned`, `status`. Combinable: `client`, `title`, `signer`, `amount_band`, `amount_min_cents`, `amount_max_cents`, `sent_after`, `sent_before`, `created_after`, `created_before`, `limit`, `offset`. |
| `GET /api/v1/proposals/:id` | `read` | Get proposal summary, markup, and signer statuses. Never leaks tokens, hashes, HMACs, IPs, UAs, signature paths, or rendered HTML. |
| `POST /api/v1/proposals` | `write` | Create a **draft** proposal (`{ title, markup }`). Returns `{ proposal, warnings }`; `warnings` lists markup content that was dropped or misread. Never sends an invite. |
| `POST /api/v1/proposals/:id/lost` | `write` | Mark `sent` or `viewed` proposal lost (`{ reason, note? }`). |
| `POST /api/v1/proposals/:id/reopen` | `write` | Reopen a `lost` proposal to `sent` or `viewed`. |
| `POST /api/v1/proposals/:id/remind/preview` | `write` | Preview reminder & mint a 5-minute one-time `confirm_token`. Does not send mail. |
| `POST /api/v1/proposals/:id/remind/confirm` | `write` | Consume `confirm_token`, rotate invite link, and send reminder email. |

---

## Stdio MCP Server (`mcp/server.js`)

Connect any MCP-capable AI client using stdio transport:

```json
{
  "mcpServers": {
    "prosign": {
      "command": "node",
      "args": ["/path/to/prosign/mcp/server.js"],
      "env": {
        "SIGN_API_BASE": "https://sign.yourfirm.com",
        "SIGN_API_KEY": "your-read-or-write-api-key",
        "SIGN_API_SCOPE": "write"
      }
    }
  }
}
```

- `SIGN_API_SCOPE=read` exposes `prosign_list_proposals` and `prosign_get_proposal`.
- `SIGN_API_SCOPE=write` adds `prosign_create_draft`, `prosign_mark_lost`, `prosign_reopen`, `prosign_remind_preview`, and `prosign_remind_confirm`.
- `prosign_create_draft` carries the full markup syntax and an example in its tool definition, so agents need no separate instructions.
- The MCP server is strictly an HTTP client of `/api/v1`: it cannot open SQLite, cannot read `/data/files`, cannot send a first invite, and enforces in-session preview-before-confirm on reminders.

---

## Security & Backups Summary

- **Threat model & limits:** Read [THREAT_MODEL.md](THREAT_MODEL.md).
- **Vulnerability reports:** Read [SECURITY.md](SECURITY.md) and use GitHub private vulnerability reporting.
- **File modes:** Keep `.env` and `/data/app.sqlite` readable/writable by owner only (`chmod 600`).
- **Backups:** Back up `/data` (`app.sqlite` via SQLite online backup `.backup` or while stopped, plus `/data/files`). Encrypt backups before storing off-host. ProSign intentionally does not ship vendor-specific backup scripts.

---

## Contributing & Release Rules

- **Architecture reference:** See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
- **Running tests:**
  ```bash
  npm test
  npm run test:scrub
  node scripts/scrub-check.js --public-release
  ```
- **Scope guardrails:** Keep ProSign focused on single-firm proposal signing. Do not introduce payment capture, multi-tenant auth, raw HTML blocks, external font/icon CDNs, or vendor-locked mail/storage SDKs in core.
- **Release checklist:** Before cutting a public tag:
  1. Ensure `npm test` passes cleanly on Node 24 with zero network calls.
  2. Run `npm run test:scrub` (or `node scripts/scrub-check.js --public-release`) and verify zero failures (no `.env`, no banned strings, no internal planning docs, compliant `AGENTS.md`).
  3. Confirm `config/consent.md` and `config/plans.json` remain generic placeholders.

---

## License

ProSign is licensed under the **GNU Affero General Public License v3.0 or later** (`AGPL-3.0-or-later`). See [LICENSE](LICENSE).
