# Security Policy

ProSign is a self-hosted proposal signing app. Please report suspected vulnerabilities privately so operators can patch before details are public.

## Reporting a vulnerability

Use GitHub private vulnerability reporting for this repository:

1. Open the repository on GitHub.
2. Go to **Security**.
3. Choose **Report a vulnerability** (GitHub Security Advisories / private vulnerability reporting).

That channel is visible only to the repository maintainers. Do not open a public issue, pull request, or discussion for a suspected vulnerability, and do not include live invite tokens, operator secrets, client documents, or production `.env` values in the report.

If private reporting is not yet enabled on the repository, contact the maintainers through GitHub and ask them to enable **Private vulnerability reporting** rather than posting exploit details in public.

## What to include

- A short description of the issue and the affected version or commit
- Steps to reproduce against a local or disposable install with fake data
- The impact you observed
- Any suggested fix, if you have one

## What to expect

Maintainers will acknowledge a complete report, investigate it, and coordinate a fix and disclosure timeline. Please give a reasonable window to patch before any public write-up.

## Scope notes

Read [THREAT_MODEL.md](THREAT_MODEL.md) for documented product limits, including forwarded invite links and the operator-held evidence HMAC. Those known limits are not undisclosed vulnerabilities.
