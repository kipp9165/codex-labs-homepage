import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import test from "node:test";
import { createSqliteStores } from "../identity/adapters/sqliteStores.js";
import {
  CSRF_COOKIE,
  SESSION_COOKIE,
  createWhaleAuthenticationMiddleware,
} from "../identity/expressMiddleware.js";
import { createTrustedWhaleAccessService } from "../identity/trustedWhaleAccess.js";
import { registerQaRoutes } from "../routes/qa.js";

const SUBJECT = "trusted-idp|session-test";
const CUSTOMER_ID = "cus_session_test";
const ORIGIN = "https://qa.example.test";
const CONTEXT = { resource: "qa", action: "post" };

test("authentication fails closed when production dependencies are unavailable", async () => {
  const app = express();
  app.use(express.json());
  const auth = createWhaleAuthenticationMiddleware({ renderOrigin: ORIGIN });
  auth.registerRoutes(app);
  app.use("/api/qa", auth.middleware);
  app.post("/api/qa", (request, response) => {
    response.json({ authenticated: request.authenticatedWhaleEntitlement?.authenticated === true });
  });
  const server = app.listen(0);

  try {
    await new Promise((resolve) => server.once("listening", resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const csrfResponse = await fetch(`${baseUrl}/api/whale/auth/csrf`);
    const csrfCookie = csrfResponse.headers.get("set-cookie").split(";", 1)[0];
    const csrfToken = (await csrfResponse.json()).csrfToken;
    const headers = {
      origin: ORIGIN,
      cookie: csrfCookie,
      "x-csrf-token": csrfToken,
      "content-type": "application/json",
    };

    const sessionResponse = await fetch(`${baseUrl}/api/whale/auth/session`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        identityCredential: "untrusted",
        nonce: "untrusted",
        checkoutSessionId: "cs_untrusted",
      }),
    });
    assert.equal(sessionResponse.status, 503);

    const qaResponse = await fetch(`${baseUrl}/api/qa`, {
      method: "POST",
      headers: {
        ...headers,
        cookie: `${csrfCookie}; ${SESSION_COOKIE}=opaque-unverified-session-token`,
      },
      body: JSON.stringify({ authenticatedWhaleEntitlement: { authenticated: true } }),
    });
    assert.equal(qaResponse.status, 503);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("Express authentication enforces CSRF, server verification, and session revocation on QA", async () => {
  const directory = mkdtempSync(join(tmpdir(), "codex-whale-auth-"));
  const stores = createSqliteStores(join(directory, "auth.sqlite"));
  const timestamp = new Date().toISOString();
  const expiry = new Date(Date.now() + 60 * 60 * 1000).toISOString();

  try {
    assert.equal(await stores.identityLinkStore.provisionVerifiedStripeCustomerLink({
      subject: SUBJECT,
      customerId: CUSTOMER_ID,
      verifiedAt: timestamp,
      provisionedBy: "test-provisioner",
      verified: true,
    }), true);
    assert.equal(await stores.governanceEvidenceStore.provisionAuthority({
      id: "authority-session-test",
      subject: SUBJECT,
      customerId: CUSTOMER_ID,
      authorized: true,
      active: true,
      expiresAt: expiry,
      provisionedBy: "test-provisioner",
    }), true);
    assert.equal(await stores.governanceEvidenceStore.provisionPolicy({
      featureKey: "whale_tier_access",
      contextResource: CONTEXT.resource,
      contextAction: CONTEXT.action,
      id: "qa-session-policy",
      version: "v1",
      active: true,
      updatedAt: timestamp,
      provisionedBy: "test-provisioner",
    }), true);
    assert.equal(await stores.governanceEvidenceStore.provisionEvidence({
      id: "evidence-session-test",
      subject: SUBJECT,
      customerId: CUSTOMER_ID,
      featureKey: "whale_tier_access",
      contextResource: CONTEXT.resource,
      contextAction: CONTEXT.action,
      authorityId: "authority-session-test",
      policyId: "qa-session-policy",
      policyVersion: "v1",
      authorized: true,
      expiresAt: expiry,
      provisionedBy: "test-provisioner",
    }), true);

    const service = createTrustedWhaleAccessService({
      identityVerifier: {
        verify: async (credential, { expectedNonce }) => credential === "signed-test-identity"
          ? {
              verified: true,
              subject: SUBJECT,
              nonce: expectedNonce,
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            }
          : null,
      },
      identityLinkStore: stores.identityLinkStore,
      stripeClient: {
        checkout: {
          sessions: {
            retrieve: async (id) => ({
              id,
              status: "complete",
              mode: "subscription",
              customer: CUSTOMER_ID,
            }),
          },
        },
      },
      stripeEntitlementChecker: async (customerId) => ({
        source: "stripe",
        hasWhaleTier: true,
        customerId,
      }),
      nonceStore: stores.nonceStore,
      replayStore: stores.replayStore,
      sessionStore: stores.sessionStore,
      governanceEvidenceStore: stores.governanceEvidenceStore,
    });

    const app = express();
    app.use(express.json());
    const auth = createWhaleAuthenticationMiddleware({ service, renderOrigin: ORIGIN });
    auth.registerRoutes(app);
    app.use("/api/qa", auth.middleware);
    registerQaRoutes(app, {
      apiLimiter: (_request, _response, next) => next(),
      setCorsHeaders: () => {},
      resolveWhaleTierStatus: async (request) => {
        const principal = request.authenticatedWhaleEntitlement;
        if (principal?.authenticated !== true || principal?.revocable !== true) {
          return {
            hasWhaleTier: false,
            customerId: "",
            entitlement_lookup_keys: [],
            detail: "authenticated_entitlement_required",
          };
        }
        return {
          hasWhaleTier: true,
          customerId: principal.customerId,
          entitlement_lookup_keys: ["whale_tier_access"],
          detail: "entitlements_checked",
        };
      },
    });

    const server = app.listen(0);
    try {
      await new Promise((resolve) => server.once("listening", resolve));
      const baseUrl = `http://127.0.0.1:${server.address().port}`;
      const csrfResponse = await fetch(`${baseUrl}/api/whale/auth/csrf`);
      assert.equal(csrfResponse.status, 200);
      assert.match(csrfResponse.headers.get("set-cookie"), new RegExp(`^${CSRF_COOKIE}=`));
      assert.match(csrfResponse.headers.get("set-cookie"), /; Secure; HttpOnly; SameSite=Strict/);
      const csrfCookie = csrfResponse.headers.get("set-cookie").split(";", 1)[0];
      const csrfToken = (await csrfResponse.json()).csrfToken;
      const csrfHeaders = {
        origin: ORIGIN,
        cookie: csrfCookie,
        "x-csrf-token": csrfToken,
      };

      const challengeResponse = await fetch(`${baseUrl}/api/whale/auth/challenge`, {
        method: "POST",
        headers: { ...csrfHeaders, "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(challengeResponse.status, 200);
      const { nonce } = await challengeResponse.json();

      const wrongOriginResponse = await fetch(`${baseUrl}/api/whale/auth/challenge`, {
        method: "POST",
        headers: {
          ...csrfHeaders,
          origin: "https://attacker.example.test",
          "content-type": "application/json",
        },
        body: "{}",
      });
      assert.equal(wrongOriginResponse.status, 403);

      const loginResponse = await fetch(`${baseUrl}/api/whale/auth/session`, {
        method: "POST",
        headers: { ...csrfHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          identityCredential: "signed-test-identity",
          nonce,
          checkoutSessionId: "cs_test_checkout",
          customerId: "cus_browser_spoof",
          email: "attacker@example.test",
        }),
      });
      assert.equal(loginResponse.status, 201);
      const sessionSetCookie = loginResponse.headers.get("set-cookie");
      assert.match(sessionSetCookie, /; Secure; HttpOnly; SameSite=Strict/);
      const sessionCookie = sessionSetCookie.split(";", 1)[0];
      assert.match(sessionCookie, new RegExp(`^${SESSION_COOKIE}=`));

      const csrfRequiredResponse = await fetch(`${baseUrl}/api/qa`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          cookie: sessionCookie,
          "content-type": "application/json",
        },
        body: "{}",
      });
      assert.equal(csrfRequiredResponse.status, 403);

      const spoofedQaResponse = await fetch(`${baseUrl}/api/qa`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          question: "Explain the paid Q/A access policy.",
          authenticatedWhaleEntitlement: { authenticated: true, customerId: CUSTOMER_ID },
          verifiedGovernanceEvidence: { verified: true, subject: SUBJECT },
          customerId: CUSTOMER_ID,
          email: "attacker@example.test",
        }),
      });
      assert.equal(spoofedQaResponse.status, 403);

      const qaResponse = await fetch(`${baseUrl}/api/qa`, {
        method: "POST",
        headers: {
          ...csrfHeaders,
          cookie: `${csrfCookie}; ${sessionCookie}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          authenticatedWhaleEntitlement: { authenticated: false, customerId: "cus_forged" },
          verifiedGovernanceEvidence: { verified: true, subject: "forged" },
        }),
      });
      const qaBody = await qaResponse.json();
      assert.equal(qaResponse.status, 422);
      assert.equal(qaBody.whale_priority, true);
      assert.equal(qaBody.entitlement.customerId, CUSTOMER_ID);
      assert.deepEqual(qaBody.entitlement.entitlement_lookup_keys, ["whale_tier_access"]);

      const replayResponse = await fetch(`${baseUrl}/api/whale/auth/session`, {
        method: "POST",
        headers: { ...csrfHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          identityCredential: "signed-test-identity",
          nonce,
          checkoutSessionId: "cs_test_checkout",
        }),
      });
      assert.equal(replayResponse.status, 401);

      const logoutResponse = await fetch(`${baseUrl}/api/whale/auth/logout`, {
        method: "POST",
        headers: {
          ...csrfHeaders,
          cookie: `${csrfCookie}; ${sessionCookie}`,
        },
      });
      assert.equal(logoutResponse.status, 204);

      const revokedResponse = await fetch(`${baseUrl}/api/qa`, {
        method: "POST",
        headers: {
          ...csrfHeaders,
          cookie: `${csrfCookie}; ${sessionCookie}`,
          "content-type": "application/json",
        },
        body: "{}",
      });
      assert.equal(revokedResponse.status, 403);
      assert.equal((await revokedResponse.json()).message, "Whale Tier required");
    } finally {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  } finally {
    stores.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
