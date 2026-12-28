import { createHash, randomBytes } from "node:crypto";
import { WHALE_TIER_FEATURE_KEY } from "../entitlements/checkWhaleTier.js";

const DEFAULT_SESSION_TTL_MS = 15 * 60 * 1000;
const MAX_SESSION_TTL_MS = 60 * 60 * 1000;

function assertFunction(target, method, name) {
  if (!target || typeof target[method] !== "function") {
    throw new TypeError(`${name}.${method} is required`);
  }
}

function assertDurableAdapter(adapter, name) {
  if (adapter?.durability !== "durable") {
    throw new TypeError(`${name} must provide durable storage`);
  }
}

function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

function hashNonce(nonce) {
  return createHash("sha256").update(nonce).digest("hex");
}

function validContext(context) {
  return context
    && typeof context.resource === "string"
    && context.resource.length > 0
    && typeof context.action === "string"
    && context.action.length > 0;
}

function validEvidence(evidence, subject, customerId, context, currentTime) {
  return evidence
    && evidence.subject === subject
    && evidence.customerId === customerId
    && evidence.authorized === true
    && evidence.revoked === false
    && typeof evidence.authorityId === "string"
    && evidence.authorityId.length > 0
    && typeof evidence.policyId === "string"
    && evidence.policyId.length > 0
    && typeof evidence.policyVersion === "string"
    && evidence.policyVersion.length > 0
    && evidence.context?.resource === context.resource
    && evidence.context?.action === context.action
    && Number.isFinite(Date.parse(evidence.expiresAt))
    && Date.parse(evidence.expiresAt) > currentTime;
}

function validSession(session, currentTime) {
  return session
    && typeof session.subject === "string"
    && session.subject.length > 0
    && typeof session.customerId === "string"
    && session.customerId.startsWith("cus_")
    && session.revokedAt === null
    && Number.isFinite(Date.parse(session.expiresAt))
    && Date.parse(session.expiresAt) > currentTime;
}

export function createTrustedWhaleAccessService({
  identityVerifier,
  identityLinkStore,
  stripeClient,
  stripeEntitlementChecker,
  nonceStore,
  replayStore,
  sessionStore,
  governanceEvidenceStore,
  now = () => Date.now(),
  sessionTtlMs = DEFAULT_SESSION_TTL_MS,
} = {}) {
  assertFunction(identityVerifier, "verify", "identityVerifier");
  assertDurableAdapter(identityLinkStore, "identityLinkStore");
  assertFunction(identityLinkStore, "findVerifiedStripeCustomerId", "identityLinkStore");
  assertFunction(stripeClient?.checkout?.sessions, "retrieve", "stripeClient.checkout.sessions");
  if (typeof stripeEntitlementChecker !== "function") {
    throw new TypeError("stripeEntitlementChecker is required");
  }
  assertDurableAdapter(nonceStore, "nonceStore");
  assertFunction(nonceStore, "create", "nonceStore");
  assertFunction(nonceStore, "consume", "nonceStore");
  assertDurableAdapter(replayStore, "replayStore");
  assertFunction(replayStore, "consume", "replayStore");
  assertDurableAdapter(sessionStore, "sessionStore");
  assertFunction(sessionStore, "create", "sessionStore");
  assertFunction(sessionStore, "get", "sessionStore");
  assertFunction(sessionStore, "revoke", "sessionStore");
  assertDurableAdapter(governanceEvidenceStore, "governanceEvidenceStore");
  assertFunction(governanceEvidenceStore, "getCurrentEvidence", "governanceEvidenceStore");
  assertFunction(governanceEvidenceStore, "getCurrentAuthority", "governanceEvidenceStore");
  assertFunction(governanceEvidenceStore, "getCurrentPolicy", "governanceEvidenceStore");

  if (!Number.isInteger(sessionTtlMs) || sessionTtlMs <= 0 || sessionTtlMs > MAX_SESSION_TTL_MS) {
    throw new RangeError(`sessionTtlMs must be between 1 and ${MAX_SESSION_TTL_MS}`);
  }

  async function getEvidence(subject, customerId, context, featureKey) {
    const query = {
      subject,
      customerId,
      featureKey,
      context,
    };
    const evidence = await governanceEvidenceStore.getCurrentEvidence(query);
    if (!validEvidence(evidence, subject, customerId, context, now())) {
      return null;
    }

    const [authority, policy] = await Promise.all([
      governanceEvidenceStore.getCurrentAuthority({
        authorityId: evidence.authorityId,
        subject,
        customerId,
        featureKey,
        context,
      }),
      governanceEvidenceStore.getCurrentPolicy({ featureKey, context }),
    ]);
    if (authority?.id !== evidence.authorityId
      || authority.subject !== subject
      || authority.customerId !== customerId
      || authority.authorized !== true
      || authority.revoked !== false
      || authority.active !== true
      || !Number.isFinite(Date.parse(authority.expiresAt))
      || Date.parse(authority.expiresAt) <= now()
      || policy?.active !== true
      || policy.id !== evidence.policyId
      || policy.version !== evidence.policyVersion) {
      return null;
    }
    return evidence;
  }

  async function hasActiveEntitlement(customerId, featureKey) {
    const result = await stripeEntitlementChecker(customerId, featureKey);
    return result?.source === "stripe"
      && result.hasWhaleTier === true
      && result.customerId === customerId;
  }

  async function getLinkedCustomerId(subject) {
    const link = await identityLinkStore.findVerifiedStripeCustomerId(subject);
    return link?.verified === true
      && typeof link.customerId === "string"
      && link.customerId.startsWith("cus_")
      ? link.customerId
      : "";
  }

  return Object.freeze({
    async issueLoginNonce() {
      const nonce = randomBytes(32).toString("base64url");
      const expiresAt = new Date(now() + 5 * 60 * 1000).toISOString();
      if (await nonceStore.create(hashNonce(nonce), expiresAt) !== true) {
        throw new Error("identity_nonce_persistence_failed");
      }
      return { nonce, expiresAt };
    },

    async issueSession({
      identityCredential,
      expectedNonce,
      checkoutSessionId,
      context,
    } = {}) {
      if (!identityCredential || typeof expectedNonce !== "string" || !expectedNonce
        || (checkoutSessionId !== undefined && (typeof checkoutSessionId !== "string" || !checkoutSessionId))
        || !validContext(context)) {
        throw new TypeError("independent identity, nonce, and context are required");
      }
      const featureKey = WHALE_TIER_FEATURE_KEY;

      if (await nonceStore.consume(hashNonce(expectedNonce), new Date(now()).toISOString()) !== true) {
        throw new Error("identity_nonce_invalid_or_expired");
      }

      const identity = await identityVerifier.verify(identityCredential, { expectedNonce });
      if (identity?.verified !== true
        || typeof identity.subject !== "string"
        || !identity.subject
        || identity.nonce !== expectedNonce
        || !Number.isFinite(Date.parse(identity.expiresAt))
        || Date.parse(identity.expiresAt) <= now()) {
        throw new Error("independent_identity_verification_failed");
      }

      const linkedCustomerId = await getLinkedCustomerId(identity.subject);
      if (!linkedCustomerId) {
        throw new Error("identity_customer_link_unverified");
      }

      let checkout;
      if (checkoutSessionId) {
        checkout = await stripeClient.checkout.sessions.retrieve(checkoutSessionId);
      } else {
        assertFunction(stripeClient.checkout.sessions, "list", "stripeClient.checkout.sessions");
        for await (const candidate of stripeClient.checkout.sessions.list({
          customer: linkedCustomerId,
          status: "complete",
          limit: 100,
        })) {
          if (candidate.mode === "subscription") {
            checkout = candidate;
            break;
          }
        }
      }
      const customerId = typeof checkout?.customer === "string" ? checkout.customer : checkout?.customer?.id;
      if ((checkoutSessionId && checkout?.id !== checkoutSessionId)
        || typeof checkout?.id !== "string" || !checkout.id
        || checkout.status !== "complete"
        || checkout.mode !== "subscription"
        || typeof customerId !== "string"
        || !customerId.startsWith("cus_")) {
        throw new Error("stripe_checkout_session_invalid");
      }

      if (linkedCustomerId !== customerId) {
        throw new Error("identity_customer_link_unverified");
      }
      if (!await hasActiveEntitlement(customerId, featureKey)) {
        throw new Error("stripe_entitlement_inactive");
      }
      if (!await getEvidence(identity.subject, customerId, context, featureKey)) {
        throw new Error("governance_evidence_invalid");
      }

      const replayKey = `identity:${identity.subject}:${identity.nonce}`;
      if (await replayStore.consume(replayKey, identity.expiresAt) !== true) {
        throw new Error("identity_assertion_replayed");
      }

      const issuedAt = now();
      const expiresAt = new Date(issuedAt + sessionTtlMs).toISOString();
      const sessionToken = randomBytes(32).toString("base64url");
      const stored = await sessionStore.create(hashToken(sessionToken), {
        subject: identity.subject,
        customerId,
        issuedAt: new Date(issuedAt).toISOString(),
        expiresAt,
        revokedAt: null,
      });
      if (stored !== true) {
        throw new Error("authenticated_session_persistence_failed");
      }
      return { sessionToken, expiresAt };
    },

    async authenticateSession(sessionToken, { context } = {}) {
      if (typeof sessionToken !== "string" || sessionToken.length < 32
        || !validContext(context)) {
        return null;
      }

      const featureKey = WHALE_TIER_FEATURE_KEY;
      const session = await sessionStore.get(hashToken(sessionToken));
      if (!validSession(session, now())) {
        return null;
      }
      if (await getLinkedCustomerId(session.subject) !== session.customerId
        || !await hasActiveEntitlement(session.customerId, featureKey)) {
        return null;
      }

      const evidence = await getEvidence(session.subject, session.customerId, context, featureKey);
      if (!evidence) {
        return null;
      }
      return {
        authenticated: true,
        revocable: true,
        subject: session.subject,
        customerId: session.customerId,
        sessionExpiresAt: session.expiresAt,
        authorityId: evidence.authorityId,
        policyId: evidence.policyId,
        policyVersion: evidence.policyVersion,
        evidenceExpiresAt: evidence.expiresAt,
        context: { resource: context.resource, action: context.action },
        verifiedGovernanceEvidence: { ...evidence, verified: true },
      };
    },

    async revokeSession(sessionToken) {
      if (typeof sessionToken !== "string" || sessionToken.length < 32) {
        return false;
      }
      return await sessionStore.revoke(
        hashToken(sessionToken),
        new Date(now()).toISOString(),
      ) === true;
    },
  });
}
