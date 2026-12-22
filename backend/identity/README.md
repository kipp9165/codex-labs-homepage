# Trusted Whale identity and governance interfaces

Whale sessions require an independently verified identity assertion, a
server-retrieved Stripe Checkout session, a verified identity-to-customer link,
an active server-side Stripe entitlement, a one-time identity nonce, and
current governance evidence. Checkout metadata, customer IDs, email addresses,
and subscription IDs supplied by a browser are not identity or entitlement
evidence. The identity verifier must validate the provider signature, issuer,
audience, expiry, and nonce. The customer link must come from an authoritative
server-side identity-linking process, not an email match.

`createTrustedWhaleAccessService` defines the required adapter contract.
Identity-link, replay, session, and governance adapters must be durable and
server-owned. Governance evidence must include the current authority,
revocation state, policy version, expiry, and request context. Authority
status and policy identity/version are resolved from current server-owned
records on each request.
Session tokens are random opaque credentials; only their SHA-256 hashes are persisted.
Identity links, Stripe entitlements, and governance evidence are rechecked
when authenticating each request, and the session store supports revocation.
Replay consumption must be atomic. Any eventual browser transport must use a
Secure, HttpOnly, SameSite cookie and appropriate CSRF protections.

No production identity provider, verified identity-to-customer link store,
replay store, revocable session store, or durable governance authority store
is configured in this repository. The QA route therefore fails closed unless
trusted server middleware attaches verified, revocable session evidence. The
existing non-revocable HMAC token path has been removed. No temporary or
process-memory adapter is provided.

Website HTML/CSS, Stripe billing settings, and Rust execution-proof
enforcement are unchanged. Deployment remains unconfigured pending the
external production identity and authority dependencies.
