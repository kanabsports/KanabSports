# Named administrator access

The original `howdy@kanabsports.com` owner remains protected. Additional administrators use their own email, recovery links, passwords and sessions. Their email addresses live in the D1 `admin_grants` table, not in public source code.

## Add or remove an administrator

Sign in as the original owner at `/admin.html`. Open **Kanab Sports → Settings → Administrator access**. Add the person's name and email, then share the displayed sign-in address. The new administrator chooses **Email Me a Setup / Recovery Link** and creates their own password. Adding the grant itself does not send email.

Use **Remove access** to revoke an administrator. It disables the grant and deletes that person's admin sessions, unused login links, saved admin password, session-review records and owner-console notification subscriptions. Re-adding the same address starts a new grant and requires a fresh sign-in setup.

Additional administrators can use the operational admin APIs, business ledger and role previews. Only the original owner can list, grant or revoke administrators. Each person can set only their own password. Access granted here does not grant GitHub or Cloudflare membership; remove those separately when offboarding.

## Operator endpoint

`GET /api/admin-access` lists grants for an authenticated original-owner session.

`POST /api/admin-access` accepts JSON, requires the original-owner session and a same-origin `Origin` header:

```json
{"action":"grant","name":"Example Developer","email":"developer@example.invalid"}
```

```json
{"action":"revoke","email":"developer@example.invalid"}
```

The primary owner cannot be changed or removed through this endpoint. Provisioning and revocation are recorded in `admin_access_events`. No bearer token, public setup route, or shared administrator password is introduced.

## Authorization and revocation

`functions/_lib/admin-access.js` is the common check used by the dashboard and all APIs that import its `authenticate` export, including the business API, owner notifications, demo roles and session-review renewal. Every request checks the live grant.

Additional-admin session and login-link tokens contain a random grant generation plus 256 random bits; only their full hashes are stored. The generation must match the current active grant. This prevents old credentials from working again after revocation/re-grant, including credentials issued by a request that was already in flight. Existing original-owner sessions keep their format and continue to work.

Revocation blocks subsequent authorized requests. It cannot undo a request or external notification already completed or erase data already downloaded. Infrastructure access must be removed separately.

The existing request-time `CREATE TABLE IF NOT EXISTS` convention is preserved. The change adds `admin_grants` and `admin_access_events`; it does not change the shape of existing user/session tables.

## Checks

Run with Node 24:

```sh
node tests/admin-access.test.mjs
node tests/owner-signin.mjs
node tests/owner-business.mjs
node tests/owner-push.mjs
node tests/owner-demo.test.mjs
node tests/session-review.test.mjs
```

The tests use local SQLite and simulated email/Turnstile responses. Before production acceptance, verify original-owner sign-in and a named administrator's setup/sign-in in the real browser, and verify revocation from a second session. No test sends a real invitation.
