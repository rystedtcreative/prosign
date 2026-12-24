# ProSign Threat Model & Honest Boundaries

ProSign is designed assuming the source code is public, the server is reachable over the internet, and a database backup or file could eventually leak.

---

## What ProSign Is Not

Be upfront with your team and clients about what a self-hosted simple e-signature tool does and does not guarantee:

1. **Not a third-party witness.** The evidence HMAC is computed with your server's `HASH_SECRET`. It detects tampering between the database, frozen HTML, and signature PNG by anyone who does **not** hold `HASH_SECRET`, but it cannot prove integrity against a hostile operator who controls both the database and `.env`. If your transactions require an independent third-party witness or RFC 3161 trusted timestamp authority, use a commercial e-sign vendor.
2. **Not identity proofing.** An invited signer's personal email link is the signer credential. Anyone who receives a forwarded invite email can open the link and sign in that person's name until the link expires or is rotated. ProSign does not implement government ID upload, KBA, SMS OTP for signers, or qualified/advanced electronic signatures (QES/AES).
3. **Not legal advice.** `config/consent.md` ships as an obvious placeholder. Your firm's legal counsel must review and replace it outside this repository before relying on ProSign for binding agreements.
4. **Not a payment processor.** The payment plan picker records an agreed payment schedule in the signed record; it does not collect card or bank details.

---

## Threat Model Matrix

| Threat | ProSign Mitigation | Residual Limit |
|---|---|---|
| **Leaked SQLite database (`app.sqlite`)** | All capability secrets (invite links, review links, remind confirm tokens, executed PDF tokens, and admin session IDs) are stored exclusively as one-way **SHA-256 hashes**. A database dump cannot reconstruct live signing or PDF URLs. | Metadata (client names, emails, proposal text, audit IPs) is readable in plaintext unless disk/backup encryption is used. Keep `app.sqlite` mode `0600` and encrypt off-host backups. |
| **Leaked operator `.env` file** | Full compromise of admin credentials, sessions, and HMAC secret. | Documented honestly. Protect `.env` (`chmod 600`), keep it out of git and container images, and rotate all secrets immediately if exposed. |
| **Guessing a signing / review / PDF URL** | 32 random bytes (`crypto.randomBytes(32)`, 256 bits of entropy). Lookup is strictly by SHA-256 hash. Wrong-length and unknown tokens take the exact same `404` path. | None practical against brute force. |
| **Forwarded invite email** | Invite emails warn recipients not to forward the personal link. Signer must type the exact invited name, draw a signature, and check two consent boxes. | Link remains a bearer credential; forwarded link can still sign until rotated or expired. |
| **Stale invite sitting in an old mailbox** | Every reminder mints a fresh 32-byte token and overwrites `invite_token_hash`, immediately killing the previous link (`404`). | Link remains valid up to 30 days unless reminded or expired. |
| **Admin password / 2FA brute force** | bcrypt password verification + RFC 6238 TOTP (mandatory in production) + single-use TOTP time-step replay guard + SQLite rate limiters that **fail closed (`503`)** on database error. | Protect server network exposure and use a strong unique password. |
| **Session fixation / hijacking / CSRF** | SQLite-backed sessions regenerate SID on password login and TOTP completion; cookies set `HttpOnly`, `SameSite=Lax`, and `Secure` when `APP_URL` is `https://`. Every state-changing admin `POST` verifies a session-bound CSRF token with constant-time comparison. | TLS must be terminated properly in front of ProSign in production. |
| **Stolen API key / rogue AI agent** | Read key can only list/get. Write key can create drafts, mark lost, reopen, and preview/confirm reminders, but **cannot send a first invite**, cannot delete, and cannot read audit logs or signing URLs. Keys are compared by SHA-256 hash, rate-limited fail-closed, and never logged. MCP server has zero DB/file access and enforces in-session preview before confirm. | A compromised write key can still create drafts or mark open proposals lost; rotate keys in `.env` immediately if leaked. |
| **XSS / script injection in proposal markup** | Renderer HTML-escapes all author text and attributes before applying safe inline markdown (only `http://`/`https://` links). Unknown blocks are skipped, never rendered. Proposal builder submits structured fields serialized on the server. Strict CSP (`default-src 'self'`) with zero third-party script/font/icon hosts. | None known; covered by unit tests. |
| **Post-invite document tampering** | Proposal markup and rendered HTML are frozen on first invite (`frozen_at`, `frozen_html_sha256`). Builder save and markup edit both return `409 Conflict` after first invite. Evidence HMAC seals `frozen_html_sha256`. | Operators who want changes must duplicate into a new draft. |
| **Client-side price or plan tampering** | Browser posts only selected option names and `payment_plan_id`. Server validates option names against frozen markup and recomputes base, fee, total, and monthly amounts from `config/plans.json`. | Browser preview math is strictly cosmetic. |
| **Forged `X-Forwarded-For` IP** | `TRUST_PROXY` defaults to `false` (Express ignores forwarded headers). Only `loopback`, `uniquelocal`, or `loopback,uniquelocal` (for Docker Compose behind a same-host reverse proxy) are accepted; arbitrary proxy hops and wildcards are refused at boot. Rate limiters and audit logs use `req.ip` exclusively. | Never expose ProSign directly to the internet with `TRUST_PROXY` enabled; keep the published port bound to `127.0.0.1:3000`. |
| **Malicious signature upload** | Server requires `data:image/png;base64,`, verifies 8-byte PNG magic header, rejects tiny/blank buffers (`< 120` bytes) and oversized payloads (`> 1 MB`), stores files outside the web root (`0600`), and serves PNGs only to an authenticated admin session or the valid signed signer link. | Standard PNG decoding risks apply only to viewers rendering the PNG. |
| **Remind confirm replay** | Confirm token is 32 random bytes, stored hashed, bound to `(proposal_id, signer_id)`, valid for 5 minutes, and marked `used_at` in an atomic transaction **before** sending email. | Mail failure consumes the token (requiring a fresh preview) to guarantee no duplicate emails. |
| **Leaked executed PDF URL** | URL token is 256-bit random, stored hashed, serves `X-Robots-Tag: noindex, nofollow` and `Cache-Control: private, no-store`, and can be rotated from `/admin` so the old URL immediately returns `404`. | Anyone who already downloaded the PDF keeps their local copy. |
| **Booting with missing or placeholder secrets** | Boot fails hard (`exit 1`) on missing or placeholder values (`changeme`, `REPLACE_WITH_*`, short secrets, identical session & hash secrets, or missing `ADMIN_TOTP_SECRET` in production). Production also refuses `MAIL_MODE=capture`, localhost/loopback or example `APP_URL` values, `ORG_NAME=Example Studio`, and `example.com` / `.example` mail identities. | Operators must still generate real random values (`npm run setup:secrets`) and set a real public origin, firm name, and SMTP identities. |
| **Token or PII leakage in server logs** | Request path redactor strips `/sign/<tok>`, `/review/<tok>`, `/signed-pdf/<tok>`, and token query params. Structured logs emit only numeric proposal/signer IDs, never emails, names, tokens, or API keys. | Reverse proxy access logs should also be configured carefully if you wish to suppress capability paths. |

---

## Evidence Integrity Verification

At signing time, ProSign computes a canonical JSON payload containing:
- `proposal_id`, `signer_id`, `signer_name_normalized`, `signed_at` (UTC ISO-8601)
- `frozen_html_sha256` (exact SHA-256 of the frozen proposal HTML shown to the signer)
- `consent_version_id` and `consent_sha256` (exact version and SHA-256 of `config/consent.md` shown to the signer)
- `storage_key` and `signature_sha256` (exact SHA-256 of the stored PNG bytes)
- `selected_options` (server-validated option names)
- `payment_plan` (server-computed plan ID, base, fee, total, months, and per-month cents)

ProSign seals this payload with `HMAC-SHA256(HASH_SECRET, payload)`. From `/admin/proposals/:id`, click **Verify Evidence HMAC** to recompute the HTML hash, read the signature PNG from disk to verify its SHA-256, and run a constant-time HMAC check for every signer.

---

## Hardening Checklist for Operators

1. Set `chmod 600 .env` and verify `/data/app.sqlite` is owner-readable/writable only (`chmod 600`).
2. Keep ProSign bound to `127.0.0.1:3000` behind Caddy or Nginx with HTTPS and `APP_URL=https://...`.
3. Set `TRUST_PROXY=loopback,uniquelocal` for Docker Compose behind a same-host reverse proxy (or `TRUST_PROXY=loopback` for direct host Node installs); keep it unset when no trusted local proxy sits in front of ProSign.
4. Rotate any leaked executed PDF link immediately via `/admin/proposals/:id`.
5. Back up `/data` regularly and encrypt backups before copying them off the host.
