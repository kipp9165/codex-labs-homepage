import { logQaExchange } from "../baserow.js";
import { constitutionalSubstrate } from "../constitution/index.js";
import {
  resolveAuthenticatedWhaleTierStatus,
  WHALE_TIER_FEATURE_KEY,
} from "../entitlements/checkWhaleTier.js";
import { buildBlockedResponse, buildQaResponse } from "../qa/response.js";
import { syncWhaleLedgerEntry } from "../baserow.js";
import {
  logWhaleAdmissibilityBoundary,
  logWhaleEntitlementStatus,
  logWhaleRoutingDecision,
} from "../telemetry/whale.js";
import { multiScrollRouter } from "./scrolls.js";

const WHALE_CANONICAL_REFERENCES = ["PR #63"];

export function registerQaRoutes(
  app,
  {
    apiLimiter,
    setCorsHeaders,
    resolveWhaleTierStatus = resolveAuthenticatedWhaleTierStatus,
  },
) {
  const registerQaEndpoint = (routePath) => {
    app.options(routePath, (_request, response) => {
      setCorsHeaders(response);
      response.status(204).end();
    });

    app.use(routePath, apiLimiter);

    app.post(routePath, async (request, response) => {
      setCorsHeaders(response);

      const question = typeof request.body?.question === "string" ? request.body.question.trim() : "";
      const bodyDomain = typeof request.body?.domain === "string" ? request.body.domain.trim().toLowerCase() : "";
      const requestedDomain = bodyDomain === "auto" ? "" : bodyDomain;
      const timestamp = new Date().toISOString();
      const whaleTierStatus = await resolveWhaleTierStatus(request, {
        featureKey: WHALE_TIER_FEATURE_KEY,
      });
      const customerId = whaleTierStatus.customerId;
      logWhaleEntitlementStatus(whaleTierStatus);

      const executionRequest = request.body?.execution_request && typeof request.body.execution_request === "object"
        ? request.body.execution_request
        : null;
      const executionEvidence = request.verifiedGovernanceEvidence &&
        typeof request.verifiedGovernanceEvidence === "object"
        ? request.verifiedGovernanceEvidence
        : null;
      const evaluationTimestamp = Math.floor(Date.now() / 1000);

      const substrate = await constitutionalSubstrate({
        question,
        domain: requestedDomain,
        customerId: whaleTierStatus.customerId || customerId,
        whaleTierStatus,
        executionRequest,
        executionEvidence,
        evaluationTimestamp,
        governanceRegistryPath: process.env.CODEX_AUTHORITY_REGISTRY_PATH || "",
        governancePolicyPath: process.env.CODEX_GOVERNANCE_POLICY_PATH || "",
        governanceBinaryPath: process.env.CODEX_EXECUTION_PROOF_BINARY || "",
      });

      const whalePriority = !substrate.whaleGate && substrate.effectiveTier === "whale";
      const payload = {
        domain: substrate.whaleGate?.domain || substrate.domain,
        admissibility: substrate.whaleGate?.admissibility || substrate.admissibility.admissibility,
        timestamp,
        whale_priority: whalePriority,
        entitlement_lookup_keys: whaleTierStatus.entitlement_lookup_keys || [],
        classifier: {
          confidence: substrate.classification.confidence,
          domain: substrate.classification.domain,
        },
        drift: substrate.whaleGate?.drift || substrate.admissibility.drift,
        drift_frame: substrate.admissibility.drift,
        admissibility_t0: substrate.admissibility_t0,
        governance: substrate.governance,
        continuity: substrate.continuity,
        entitlement: substrate.entitlement,
        scroll_routing: multiScrollRouter(substrate.whaleGate?.domain || substrate.domain, substrate.effectiveTier),
      };

      if (whalePriority) {
        payload.canonical_references = WHALE_CANONICAL_REFERENCES;
      }

      let responseFrame;
      if (substrate.whaleGate) {
        responseFrame = buildBlockedResponse(substrate.whaleGate.message);
        payload.error = substrate.whaleGate.error;
        payload.message = substrate.whaleGate.message;
      } else if (substrate.admissibility.admissibility === "blocked") {
        // eslint-disable-next-line no-console
        console.log(
          "[DEBUG admissibility-block]",
          "reason:", "admissibility",
          "question:", String(request.body.question ?? "").slice(0, 120),
          "domain:", substrate.admissibility.domain ?? substrate.domain,
          "admissibility_delta:", substrate.admissibility.drift?.admissibility_delta,
        );
        responseFrame = buildBlockedResponse(substrate.admissibility.reason);
      } else if (substrate.admissibility.admissibility === "inconclusive") {
        responseFrame = buildQaResponse({
          question,
          domain: substrate.domain,
          admissibility: substrate.admissibility,
          tier: substrate.effectiveTier,
          advisory: substrate.advisory,
          continuity: substrate.continuity,
        });
      } else {
        responseFrame = buildQaResponse({
          question,
          domain: substrate.domain,
          admissibility: substrate.admissibility,
          tier: substrate.effectiveTier,
          advisory: substrate.advisory,
          continuity: substrate.continuity,
        });
      }

      payload.response = responseFrame;

      if (substrate.advisory) {
        payload.advisory = substrate.advisory;
      }

      logWhaleRoutingDecision({
        customerId: whaleTierStatus.customerId || customerId,
        hasWhaleTier: whaleTierStatus.hasWhaleTier,
        domain: payload.domain,
        admissibility: payload.admissibility,
        whalePriority,
        routePath,
        canonicalReferences: whalePriority ? WHALE_CANONICAL_REFERENCES : [],
      });
      logWhaleAdmissibilityBoundary({
        customerId: whaleTierStatus.customerId || customerId,
        hasWhaleTier: whaleTierStatus.hasWhaleTier,
        boundaryClassification: payload.admissibility_t0?.boundary_classification || "",
        missionCriticalBoundary: Boolean(payload.admissibility_t0?.mission_critical_boundary),
        admissibilityScore: payload.admissibility_t0?.admissibility_score || 0,
        domain: payload.domain,
      });

      try {
        await logQaExchange({
          question,
          domain: substrate.domain,
          response: responseFrame,
          admissibility: payload.admissibility,
          user_tier: substrate.effectiveTier,
          timestamp,
        });
        await syncWhaleLedgerEntry({
          ...whaleTierStatus,
          admissibility: payload.admissibility,
          canonicalReferences: whalePriority ? WHALE_CANONICAL_REFERENCES : [],
          timestamp,
        });
      } catch (error) {
        payload.logging_warning = error instanceof Error ? error.message : "Baserow logging failed";
      }

      const statusCode = payload.admissibility === "blocked"
        ? 403
        : payload.admissibility === "inconclusive"
          ? 422
          : 200;
      response.status(statusCode).json(payload);
    });
  };

  registerQaEndpoint("/api/qa");
  registerQaEndpoint("/qa");
}
