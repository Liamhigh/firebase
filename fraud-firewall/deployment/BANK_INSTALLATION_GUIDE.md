# Verum Omnis Fraud Firewall — Bank Server Installation Guide

**Version:** 6.0.0
**Constitution:** v6.0.0 (hard-coded 20% commission enforced at code level)

---

## 1. System Requirements

- Ubuntu 22.04+ (or CentOS 8+), root/sudo access
- Node.js 20+ and npm
- 100 GB+ free disk for the evidence vault
- Optional: one `llama-server` per AI model (separate ports), poppler-utils and tesseract-ocr (included automatically in the Docker image)

## 2. Install

```bash
sudo bash deployment/install.sh /opt/verum-firewall 8787
```

The script creates the `firewall-user` service account, installs dependencies with
`npm ci`, writes `/opt/verum-firewall/.env`, and registers the systemd unit
`verum-firewall.service` (`ExecStart=/usr/bin/node dist/cli.js serve`).

Docker alternative:

```bash
cd fraud-firewall/docker && docker compose up --build
curl localhost:8787/ready   # expect 200
```

## 3. Configure

Edit `/opt/verum-firewall/.env` (see `deployment/bank-config-template.env` — every
variable listed there is honored by the running firewall):

- `INSTITUTION_NAME`, `INSTITUTION_ID`, `JURISDICTION`, `FRAUD_DEPARTMENT_EMAIL`
- `FIREWALL_PORT`, `FIREWALL_VAULT_DIR` (rewrites all storage paths under it)
- `AMOUNT_THRESHOLD_ZAR`, `SUSPICIOUS_PATTERN_THRESHOLD`, `HIGH_RISK_COUNTRY_CODES`
- `VERUM_COMMISSION_EMAIL`, `VERUM_VERIFY_URL`
- `ANCHOR_MODE=offline|online` (maps to `VO_OTS_MODE`; `online` submits to public OpenTimestamps calendars)

The firewall validates the merged config with a zod schema and refuses to start on
invalid values. `VERUM_COMMISSION_PERCENT` must be 20 — anything else aborts startup.

### Rule-update fetching (on-premise privacy)

By default the firewall fetches a signed rule manifest from
`https://verumglobal.foundation/api/v1/rules/manifest` on startup (signature-verified,
read-only). To disable all outbound fetching, set:

```bash
VO_RULE_MANIFEST_URL=off
```

## 4. Create API keys

Every `/v1` and `/api/v1/admin/*` route requires `Authorization: Bearer <key>`.
Keys are stored SHA-512-hashed under the vault; the raw key is printed once:

```bash
cd /opt/verum-firewall/app
vo-firewall keys create --role analyst
vo-firewall keys create --role compliance_officer   # for /api/v1/admin/*
```

Roles (minimum per route): `analyst` < `lead` < `counsel` < `compliance_officer` < `head`.
Credit purchase requires `head`; sealing requires `lead`.

## 5. Email delivery (optional)

Add an `smtp` block to `config/firewall.json` and set the password via env (never in
the file):

```json
"smtp": { "enabled": true, "host": "smtp.bank.example", "port": 587,
          "user": "firewall@bank.example", "password_env": "SMTP_PASSWORD",
          "minVersion": "TLSv1.3" }
```

Emails are queued to `vault/outbound-email/` first, then sent, then moved to `sent/`;
retries at 1 min / 5 min / 30 min / 2 h, then `dead-letter/` with an audit alert.
Verum-bound messages are refused at the transport layer if they carry attachments or
anything beyond institution, case ID, amount and invoice fields.

## 6. Model servers (optional)

One llama-server per model, each with its own URL:

```bash
VO_LLAMA_URL_GEMMA3=http://127.0.0.1:8080
VO_LLAMA_URL_PHI3=http://127.0.0.1:8081
VO_LLAMA_URL_GEMMA4=http://127.0.0.1:8082
VO_LLAMA_URL_MISTRAL=http://127.0.0.1:8083
npm run verify-models    # actually calls each configured server's /health
```

Without any of these the firewall runs fully deterministic — detection and sealing
still work.

## 7. Start and verify

```bash
sudo systemctl enable --now verum-firewall
curl http://localhost:8787/health    # liveness
curl http://localhost:8787/ready     # readiness: vault writable + constitution hash + ledger
npm run health-check
```

## 8. Operations

- Request audit log: `vault/api-audit.jsonl` (rotated daily; key IDs only, never raw keys)
- Rate limits: `server.rate_limit` in `firewall.json` (429 + Retry-After)
- Invoices: `GET /v1/invoices`, `POST /v1/invoices/:id/paid`, admin commission summary
  at `/api/v1/admin/commission-summary`
- CORS: `server.cors_allowed_origins` in `firewall.json` — empty by default; add your
  console origin explicitly
