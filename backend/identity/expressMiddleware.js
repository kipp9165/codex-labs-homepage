import { randomBytes, timingSafeEqual } from "node:crypto";
import { resolveTrustedQaOrigin } from "./trustedOrigin.js";

const SESSION_COOKIE = "__Host-whale_session";
const CSRF_COOKIE = "__Host-whale_csrf";
const OIDC_COOKIE = "__Host-whale_oidc";
const AUTH_BASE_PATH = "/api/whale/auth";
const QA_CONTEXT = Object.freeze({ resource: "qa", action: "post" });
const AUTHENTICATION_DENIALS = new Set([
  "identity_nonce_invalid_or_expired",
  "independent_identity_verification_failed",
  "stripe_checkout_session_invalid",
  "identity_customer_link_unverified",
  "stripe_entitlement_inactive",
  "governance_evidence_invalid",
  "identity_assertion_replayed",
]);
const AUTHENTICATION_UNAVAILABLE = new Set([
  "identity_nonce_persistence_failed",
  "authenticated_session_persistence_failed",
]);

function parseCookies(header = "") {
  const cookies = new Map();
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (name && !cookies.has(name)) cookies.set(name, value);
  }
  return cookies;
}

function sameToken(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function setNoStore(response) {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Pragma", "no-cache");
}

function hasTrustedOrigin(request, trustedOrigin) {
  const requestOrigin = request.headers.origin;
  return typeof requestOrigin === "string" && requestOrigin === trustedOrigin;
}

function hasCsrfProof(request, cookies) {
  return sameToken(cookies.get(CSRF_COOKIE), request.headers["x-csrf-token"]);
}

function sendUnavailable(response) {
  setNoStore(response);
  response.status(503).json({ error: "whale_auth_unavailable" });
}

export function createWhaleAuthenticationMiddleware({
  service = null,
  browserOidc = null,
  renderOrigin,
} = {}) {
  const trustedOrigin = resolveTrustedQaOrigin(renderOrigin) || "";

  const middleware = async (request, response, next) => {
    const cookies = parseCookies(request.headers.cookie);
    const sessionToken = cookies.get(SESSION_COOKIE);
    if (!sessionToken) {
      next();
      return;
    }

    setNoStore(response);
    if (!trustedOrigin
      || !hasTrustedOrigin(request, trustedOrigin)
      || !hasCsrfProof(request, cookies)) {
      response.status(403).json({ error: "csrf_validation_failed" });
      return;
    }

    if (!service) {
      sendUnavailable(response);
      return;
    }

    try {
      const principal = await service.authenticateSession(sessionToken, { context: QA_CONTEXT });
      if (principal?.authenticated === true
        && principal.revocable === true
        && principal.context?.resource === QA_CONTEXT.resource
        && principal.context?.action === QA_CONTEXT.action
        && principal.verifiedGovernanceEvidence?.verified === true) {
        request.authenticatedWhaleEntitlement = principal;
        request.verifiedGovernanceEvidence = principal.verifiedGovernanceEvidence;
      }
      next();
    } catch (error) {
      next(error);
    }
  };

  function requireCsrf(request, response) {
    const cookies = parseCookies(request.headers.cookie);
    if (!trustedOrigin
      || !hasTrustedOrigin(request, trustedOrigin)
      || !hasCsrfProof(request, cookies)) {
      response.status(403).json({ error: "csrf_validation_failed" });
      return null;
    }
    return cookies;
  }

  function registerRoutes(app) {
    app.post(`${AUTH_BASE_PATH}/login`, async (request, response, next) => {
      if (!requireCsrf(request, response)) return;
      if (!browserOidc) {
        sendUnavailable(response);
        return;
      }
      try {
        const { authorizationUrl, browserToken } = await browserOidc.start();
        setNoStore(response);
        response.setHeader("Set-Cookie",
          `${OIDC_COOKIE}=${browserToken}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=300`);
        response.json({ authorizationUrl });
      } catch (error) {
        next(error);
      }
    });

    app.get(`${AUTH_BASE_PATH}/callback`, async (request, response) => {
      setNoStore(response);
      response.setHeader("Referrer-Policy", "no-referrer");
      response.setHeader("Set-Cookie",
        `${OIDC_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`);
      if (!browserOidc) {
        sendUnavailable(response);
        return;
      }
      try {
        const session = await browserOidc.complete({
          state: request.query.state,
          code: request.query.code,
          responseIssuer: request.query.iss,
          browserToken: parseCookies(request.headers.cookie).get(OIDC_COOKIE),
        });
        const secondsRemaining = Math.max(0, Math.floor((Date.parse(session.expiresAt) - Date.now()) / 1000));
        response.append("Set-Cookie",
          `${SESSION_COOKIE}=${session.sessionToken}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${secondsRemaining}`);
        response.redirect(303, "/qa.html?auth=success");
      } catch {
        console.error("whale_oidc_login_failed");
        response.redirect(303, "/qa.html?auth=failed");
      }
    });

    app.get(`${AUTH_BASE_PATH}/csrf`, (_request, response) => {
      const token = randomBytes(32).toString("base64url");
      setNoStore(response);
      response.setHeader(
        "Set-Cookie",
        `${CSRF_COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=900`,
      );
      response.status(200).json({ csrfToken: token });
    });

    app.post(`${AUTH_BASE_PATH}/challenge`, async (request, response, next) => {
      if (!requireCsrf(request, response)) return;
      if (!service) {
        sendUnavailable(response);
        return;
      }
      try {
        const nonce = await service.issueLoginNonce();
        setNoStore(response);
        response.status(200).json(nonce);
      } catch (error) {
        if (error.message === "identity_nonce_persistence_failed") {
          sendUnavailable(response);
          return;
        }
        next(error);
      }
    });

    app.post(`${AUTH_BASE_PATH}/session`, async (request, response, next) => {
      if (!requireCsrf(request, response)) return;
      if (!service) {
        sendUnavailable(response);
        return;
      }
      const { identityCredential, nonce, checkoutSessionId } = request.body ?? {};
      try {
        const session = await service.issueSession({
          identityCredential,
          expectedNonce: nonce,
          checkoutSessionId,
          context: QA_CONTEXT,
        });
        const secondsRemaining = Math.max(
          0,
          Math.floor((Date.parse(session.expiresAt) - Date.now()) / 1000),
        );
        setNoStore(response);
        response.setHeader(
          "Set-Cookie",
          `${SESSION_COOKIE}=${session.sessionToken}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${secondsRemaining}`,
        );
        response.status(201).json({ expiresAt: session.expiresAt });
      } catch (error) {
        if (error instanceof TypeError) {
          response.status(400).json({ error: "invalid_authentication_request" });
          return;
        }
        if (AUTHENTICATION_DENIALS.has(error.message)) {
          response.status(error.message === "stripe_entitlement_inactive"
            || error.message === "governance_evidence_invalid" ? 403 : 401)
            .json({ error: error.message });
          return;
        }
        if (AUTHENTICATION_UNAVAILABLE.has(error.message)) {
          response.status(503).json({ error: "whale_auth_storage_unavailable" });
          return;
        }
        next(error);
      }
    });

    app.post(`${AUTH_BASE_PATH}/logout`, async (request, response, next) => {
      const cookies = requireCsrf(request, response);
      if (!cookies) return;
      if (!service) {
        sendUnavailable(response);
        return;
      }
      try {
        await service.revokeSession(cookies.get(SESSION_COOKIE));
      } catch (error) {
        next(error);
        return;
      }
      setNoStore(response);
      response.setHeader(
        "Set-Cookie",
        `${SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`,
      );
      response.status(204).end();
    });
  }

  return Object.freeze({ middleware, registerRoutes });
}

export { AUTH_BASE_PATH, CSRF_COOKIE, OIDC_COOKIE, SESSION_COOKIE };
