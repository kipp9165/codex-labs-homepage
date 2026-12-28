import { createHash, randomBytes } from "node:crypto";
import { resolveTrustedQaOrigin } from "./trustedOrigin.js";

const CALLBACK_PATH = "/api/whale/auth/callback";
const TRANSACTION_TTL_MS = 5 * 60 * 1000;

function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

function token() {
  return randomBytes(32).toString("base64url");
}

function trustedEndpoint(value, issuerOrigin) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.origin !== issuerOrigin
    || url.username || url.password || url.hash) {
    throw new TypeError("OIDC endpoints must use the trusted issuer origin");
  }
  return url;
}

export function createBrowserOidcFlow({
  issuer,
  clientId,
  clientSecret,
  authorizationEndpoint,
  tokenEndpoint,
  renderOrigin,
  transactionStore,
  service,
  fetchToken = fetch,
  now = () => Date.now(),
} = {}) {
  const issuerUrl = new URL(issuer);
  const originUrl = new URL(renderOrigin);
  const trustedOrigin = resolveTrustedQaOrigin(renderOrigin);
  if (issuerUrl.protocol !== "https:" || issuerUrl.username || issuerUrl.password
    || !trustedOrigin || originUrl.origin !== trustedOrigin
    || typeof clientId !== "string" || !clientId
    || typeof clientSecret !== "string" || !clientSecret
    || transactionStore?.durability !== "durable"
    || typeof transactionStore.create !== "function"
    || typeof transactionStore.consume !== "function"
    || typeof service?.issueLoginNonce !== "function"
    || typeof service?.issueSession !== "function") {
    throw new TypeError("trusted OIDC configuration and durable transaction storage are required");
  }
  const authorizationUrl = trustedEndpoint(authorizationEndpoint, issuerUrl.origin);
  const tokenUrl = trustedEndpoint(tokenEndpoint, issuerUrl.origin);
  const redirectUri = new URL(CALLBACK_PATH, originUrl.origin).href;

  return Object.freeze({
    async start() {
      const { nonce, expiresAt } = await service.issueLoginNonce();
      const state = token();
      const browserToken = token();
      const codeVerifier = token();
      const transactionExpiry = new Date(Math.min(Date.parse(expiresAt), now() + TRANSACTION_TTL_MS)).toISOString();
      if (!await transactionStore.create(hash(state), hash(browserToken), {
        nonce,
        codeVerifier,
        expiresAt: transactionExpiry,
      })) {
        throw new Error("oidc_transaction_persistence_failed");
      }
      const url = new URL(authorizationUrl);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("client_id", clientId);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("scope", "openid");
      url.searchParams.set("state", state);
      url.searchParams.set("nonce", nonce);
      url.searchParams.set("code_challenge", createHash("sha256").update(codeVerifier).digest("base64url"));
      url.searchParams.set("code_challenge_method", "S256");
      return { authorizationUrl: url.href, browserToken };
    },

    async complete({ state, browserToken, code, responseIssuer } = {}) {
      if (typeof state !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(state)
        || typeof browserToken !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(browserToken)
        || typeof code !== "string" || !code || code.length > 4096
        || (responseIssuer !== undefined && responseIssuer !== issuer)) {
        throw new Error("oidc_callback_invalid");
      }
      const transaction = await transactionStore.consume(hash(state), hash(browserToken), new Date(now()).toISOString());
      if (!transaction) throw new Error("oidc_callback_invalid");

      const response = await fetchToken(tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
          client_id: clientId,
          client_secret: clientSecret,
          code_verifier: transaction.codeVerifier,
        }),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error("oidc_token_exchange_failed");
      const tokens = await response.json();
      if (typeof tokens.id_token !== "string" || !tokens.id_token) {
        throw new Error("oidc_token_exchange_failed");
      }
      return service.issueSession({
        identityCredential: tokens.id_token,
        expectedNonce: transaction.nonce,
        context: { resource: "qa", action: "post" },
      });
    },
  });
}

export { CALLBACK_PATH };
