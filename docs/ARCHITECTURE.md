# ProSign Architecture

## Overview

ProSign is a single-process Node 24 + Express 5 application backed by built-in `node:sqlite` and a local volume (`/data`) for signature images and cached PDFs.

```
Browser / Reverse Proxy (TLS)
        │
        ▼
  Express 5 (app.js, loopback 127.0.0.1:3000)
  ├── /health                   -> SQLite + storage readiness check
  ├── /brand/theme.css & /logo  -> Firm accent CSS & logo (CSP-safe)
  ├── /admin/*                  -> SQLite sessions + bcrypt + TOTP + CSRF + Proposal Builder
  ├── /sign/:token/*            -> Hash-only signer flow, options, server-side plan math, signature, HMAC
  ├── /review/:token            -> Hash-only read-only reviewer page (cannot sign)
  ├── /signed-pdf/:token        -> Hash-only rotatable executed PDF (optional Chrome)
  └── /api/v1/*                 -> Bearer SHA-256 read/write HTTP API (draft-only create, remind preview+confirm)
                                         ▲
                                         │ HTTP + Bearer token only
                                   mcp/server.js (stdio MCP process)
```

---

## Data Storage (`db/database.js`)

All persistent state lives in `/data/app.sqlite` (WAL mode, `foreign_keys = ON`):

- `proposals`: Document title, extracted `client_name` & `amount_cents`, `content_markup`, `content_html`, freeze timestamps & `frozen_html_sha256`, `status`, `evidence_hmac`, `signed_pdf_token_hash`, `signed_pdf_cache_key`, and lost metadata (`lost_at`, `lost_by`, `lost_reason`, `lost_note`, `lost_prev_status`).
- `signers`: Invited signers per proposal, `invite_token_hash` (SHA-256 only), `token_expires` (30 days), signing results (`signed_at`, `signed_name`, `signature_storage_key`, `signature_sha256`, `selected_options_json`, `payment_plan_id`, `payment_plan_json`, `consent_electronic`, `consent_intent`, `consent_version_id`, `consent_sha256`, `evidence_hmac`, `expired_logged`).
- `reviewers`: Read-only review links (`review_token_hash`, `token_expires`, `viewed_at`).
- `audit_events`: Append-only chronological audit trail (`proposal_id`, `signer_id`, `event_type`, `ip_address`, `user_agent`, `metadata_json`, `created_at`).
- `api_confirm_tokens`: One-time 5-minute hashed confirm tokens bound to `(proposal_id, signer_id)`.
- `rate_limits`: Fail-closed sliding/window counters shared across restarts.
- `sessions`: SQLite-backed operator sessions keyed by `SHA-256(sid)`.
- `totp_used_steps`: Tracks recently accepted 30-second TOTP windows to block code replay.

---

## Status State Machine (`services/proposals.js`)

```
draft ──(first invite; freezes HTML)──▶ sent ──(first signer open)──▶ viewed ──(first signature)──▶ signed
                                         │                              │
                                     (mark lost)                    (mark lost)
                                         ▼                              ▼
                                       lost ──(reopen)──▶ viewed (if viewed) else sent
                                         │
                                  (signer submits)
                                         ▼
                                       signed (clears lost fields + logs lost_cleared_on_sign)

sent / viewed ──(all invites expired & none signed)──▶ expired
```

Key invariants:
- Editing markup or builder fields is allowed **only in `draft`** (returns `409` once frozen).
- Deleting a proposal is allowed **only in `draft`** (returns `409` for `sent`, `viewed`, `signed`, `expired`, `lost`).
- Inviting and reminding are refused for `signed`, `expired`, and `lost`.
- A second invited signer can still sign on their own link after the first signature; the proposal status flips to `signed` on the first signature and reminders stop.

---

## Proposal Builder & Markup Pipeline

```
Admin Visual Builder (structured blocks JSON)
        │ POST /admin/proposals or /admin/proposals/:id/edit
        ▼
services/serializer.js  ──▶  Canonical ProSign Markup
                                     │
                                     ▼ (same path as Advanced Markup & HTTP API)
services/parser.js      ──▶  validateMarkup() + parseMarkup() + extractMeta()
                                     │
                                     ▼
services/renderer.js    ──▶  Escaped HTML (no raw HTML; safe inline markdown only)
```

Switching between **Proposal Builder** and **Advanced Markup** round-trips through the server's own serializer and parser so there is strictly one document format.

---

## MCP Security Boundary (`mcp/server.js`)

- Runs as an independent stdio process on the operator's machine.
- Communicates exclusively over HTTP with `SIGN_API_BASE` using `Authorization: Bearer ${SIGN_API_KEY}`.
- Never imports `db/database.js`, `services/storage.js`, or any server secret.
- Exposes read tools (`prosign_list_proposals`, `prosign_get_proposal`) for `SIGN_API_SCOPE=read` and adds write tools (`prosign_create_draft`, `prosign_mark_lost`, `prosign_reopen`, `prosign_remind_preview`, `prosign_remind_confirm`) for `SIGN_API_SCOPE=write`.
- Tracks issued `confirm_token` values in memory for the current session so `prosign_remind_confirm` cannot be invoked without a preceding `prosign_remind_preview`.
