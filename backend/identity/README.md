# Trusted Whale identity and governance

Whale sessions require an independently verified OIDC identity, a server-
retrieved completed subscription Checkout Session, a provisioned identity-to-
Stripe-customer link, an active server-side Stripe Active Entitlement, a
single-use server-issued nonce, and current governance evidence. Browser-
supplied customer IDs, email addresses, Checkout Session IDs, and governance
evidence never establish authorization. The Checkout Session ID is only a
lookup key: its retrieved customer must match the durable identity link.

## Server configuration

The authentication service is enabled only when all of the following are
configured:

- `WHALE_AUTH_DATABASE_PATH`: path to a durable, private SQLite database on a
  persistent volume. The database is created with restrictive file permissions.
- `WHALE_OIDC_ISSUER`, `WHALE_OIDC_AUDIENCE`, and `WHALE_OIDC_JWKS_URI`: trusted
  HTTPS OIDC values. The JWKS URI must use the issuer's origin.
- `WHALE_OIDC_AUTHORIZATION_ENDPOINT`, `WHALE_OIDC_TOKEN_ENDPOINT`, and
  `WHALE_OIDC_CLIENT_SECRET`: server-side OIDC authorization-code client
  configuration. Both endpoints must use the trusted issuer's HTTPS origin;
  the audience is also the OIDC client ID.
- `STRIPE_SECRET_KEY`: server secret used to retrieve Checkout Sessions and
  recheck Stripe Active Entitlements.
- `QA_RENDER_ORIGIN` or `RENDER_EXTERNAL_URL`: the exact browser origin used
  for Origin and CSRF validation. It must be exactly
  `https://codex-labs-homepage-d848.onrender.com`; a different or noncanonical
  origin disables browser authentication.

When any dependency is missing or fails to initialize, authentication routes
return unavailable and no Whale entitlement is attached. Empty or revoked
identity/governance records also deny access. Do not use ephemeral storage for
the SQLite path.

## Trusted provisioning

Provisioning is intentionally not exposed over HTTP. Trusted server-side
provisioning code uses the durable stores returned by `createSqliteStores`:

- `identityLinkStore.provisionVerifiedStripeCustomerLink` inserts a verified
  OIDC subject/customer link. It is insert-only; a subject cannot silently be
  rebound. Revoke a link before separately provisioning a replacement.
- `governanceEvidenceStore.provisionAuthority`,
  `provisionPolicy`, and `provisionEvidence` persist authorized, active,
  expiring records. The corresponding revoke methods persist revocation or
  deactivation.

Provision a link only after independently establishing the OIDC subject and
Stripe customer relationship. Provision current authority, policy, and
context-bound evidence through an authorized server-side process. Never use
email matching or browser input as proof. Evidence is rechecked with the
authority, policy version, context, expiry, and revocation state on every
authenticated request.

## Browser session flow

1. `GET /api/whale/auth/csrf` returns a CSRF token and sets a Secure,
   HttpOnly, SameSite=Strict `__Host-whale_csrf` cookie.
2. The browser sends the exact configured Origin and the CSRF cookie/header
   pair to `POST /api/whale/auth/login`. The server creates a short-lived,
   one-time OIDC nonce, and the browser follows its authorization URL.
3. On callback, the server validates
   browser-bound state, exchanges the authorization code using PKCE, and
   verifies the returned identity token. It looks up a completed subscription
   Checkout Session for the independently linked customer on the server.
   On success it sets an opaque Secure, HttpOnly, SameSite=Strict
   `__Host-whale_session` cookie. Only its hash is persisted. The OIDC
   transaction cookie is Secure, HttpOnly, and SameSite=Lax for the callback.
4. Authenticated `POST /api/qa` and `/qa` requests must include the CSRF
   cookie/header pair and the configured Origin. The middleware revalidates
   the revocable session, identity link, Stripe entitlement, current policy,
   authority, and governance evidence before attaching server-owned request
   context. The Q/A route ignores browser-supplied identity and evidence.
5. `POST /api/whale/auth/logout` requires CSRF and revokes the durable session.

Login assertions, nonce use, and sessions are single-use/revocable as
applicable. A Stripe or storage outage never becomes entitlement proof.

The QA authentication integration does not change website markup, styles,
Stripe billing records, or Rust execution-proof enforcement. Execution
authorization still requires verified evidence and a successful Rust
execution-proof check against the configured authority registry and policy.

## Production dependencies and limitations

This repository does not include a production OIDC provider configuration,
trusted customer-link provisioning process, provisioned governance authority,
policy/evidence records, or a persistent-volume deployment configuration.
Those are external operational dependencies; until configured and provisioned,
the service deliberately denies Whale access. The OIDC verifier and the durable
storage, authorization, replay, revocation, and QA middleware flows have
automated tests, but that is not evidence of production readiness.
The browser pages are configured for `https://codex-labs-homepage-d848.onrender.com`
and redirect there before accessing the same-origin authentication API. The
server accepts only that exact origin, including when `RENDER_EXTERNAL_URL`
overrides `QA_RENDER_ORIGIN`. The registered OIDC callback must be
`https://codex-labs-homepage-d848.onrender.com/api/whale/auth/callback`.
