import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSqliteStores } from "../identity/adapters/sqliteStores.js";
import { createBrowserOidcFlow } from "../identity/browserOidc.js";

const ISSUER = "https://identity.example.test";
const APP = "https://codex-labs-homepage-d848.onrender.com";

test("OIDC authorization code flow binds PKCE and one-time state to the initiating browser", async () => {
  const directory = mkdtempSync(join(tmpdir(), "whale-oidc-"));
  const stores = createSqliteStores(join(directory, "auth.sqlite"));
  let tokenRequests = 0;
  const issued = [];
  const service = {
    issueLoginNonce: async () => ({ nonce: "server-generated-nonce", expiresAt: new Date(Date.now() + 60_000).toISOString() }),
    issueSession: async (request) => {
      issued.push(request);
      return { sessionToken: "opaque-session", expiresAt: new Date(Date.now() + 60_000).toISOString() };
    },
  };
  let verifier;
  const options = {
    issuer: ISSUER,
    clientId: "whale-client",
    clientSecret: "test-only-secret",
    authorizationEndpoint: `${ISSUER}/authorize`,
    tokenEndpoint: `${ISSUER}/token`,
    renderOrigin: APP,
    transactionStore: stores.oidcTransactionStore,
    service,
    fetchToken: async (url, request) => {
      tokenRequests += 1;
      assert.equal(String(url), `${ISSUER}/token`);
      assert.equal(request.redirect, "error");
      assert.equal(request.body.get("code"), "authorization-code");
      verifier = request.body.get("code_verifier");
      return { ok: true, json: async () => ({ id_token: "signed-provider-token" }) };
    },
  };

  try {
    assert.throws(() => createBrowserOidcFlow({
      ...options,
      authorizationEndpoint: "https://attacker.example/authorize",
    }), /trusted issuer origin/);
    assert.throws(() => createBrowserOidcFlow({
      ...options,
      tokenEndpoint: "http://identity.example.test/token",
    }), /trusted issuer origin/);
    assert.throws(() => createBrowserOidcFlow({ ...options, renderOrigin: "http://example.test" }));
    assert.throws(() => createBrowserOidcFlow({
      ...options,
      renderOrigin: "https://codex-labs-homepage.onrender.com",
    }));
    assert.throws(() => createBrowserOidcFlow({
      ...options,
      renderOrigin: `${APP}/unexpected`,
    }));

    const flow = createBrowserOidcFlow(options);
    const started = await flow.start();
    const authorization = new URL(started.authorizationUrl);
    assert.equal(authorization.origin, ISSUER);
    assert.equal(authorization.searchParams.get("redirect_uri"), `${APP}/api/whale/auth/callback`);
    assert.equal(authorization.searchParams.get("response_type"), "code");
    assert.equal(authorization.searchParams.get("code_challenge_method"), "S256");
    const state = authorization.searchParams.get("state");

    await assert.rejects(flow.complete({
      state,
      browserToken: "x".repeat(43),
      code: "authorization-code",
    }), /oidc_callback_invalid/);
    assert.equal(tokenRequests, 0);

    const session = await flow.complete({
      state,
      browserToken: started.browserToken,
      code: "authorization-code",
      responseIssuer: ISSUER,
    });
    assert.equal(session.sessionToken, "opaque-session");
    assert.equal(createHash("sha256").update(verifier).digest("base64url"), authorization.searchParams.get("code_challenge"));
    assert.deepEqual(issued[0], {
      identityCredential: "signed-provider-token",
      expectedNonce: "server-generated-nonce",
      context: { resource: "qa", action: "post" },
    });
    await assert.rejects(flow.complete({
      state,
      browserToken: started.browserToken,
      code: "authorization-code",
    }), /oidc_callback_invalid/);
    assert.equal(tokenRequests, 1);
  } finally {
    stores.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
