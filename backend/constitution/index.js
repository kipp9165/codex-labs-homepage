import { classifyDomain } from "../classifier.js";
import { evaluateAdmissibility } from "../admissibility.js";
import { getWhaleTierAccessState, WHALE_TIER_FEATURE_KEY } from "../entitlements/checkWhaleTier.js";
import { advisoryMode } from "./advisory.js";
import { admissibilityAtT0 } from "./admissibility.js";
import { continuityFrame } from "./continuity.js";
import { overrideDomain } from "./domain.js";
import { driftFrame } from "./drift.js";
import { evaluateGovernance } from "../governance/evaluator.js";

export async function constitutionalSubstrate({
  question = "",
  domain = "",
  tier = "standard",
  customerId = "",
  forceWhale = false,
  whaleTierStatus = null,
  executionRequest = null,
  executionEvidence = null,
  evaluationTimestamp,
  governanceRegistryPath,
  governancePolicyPath,
  governanceBinaryPath,
} = {}) {
  const classification = classifyDomain(question);
  const resolvedDomain = overrideDomain(domain, classification.domain);
  const entitlement = forceWhale
    ? {
        hasWhaleTier: true,
        customerId,
        entitlement_lookup_keys: [],
        matchedEntitlements: [],
        subscription: null,
        detail: "forced_whale_tier",
      }
    : whaleTierStatus || await getWhaleTierAccessState(customerId, { featureKey: WHALE_TIER_FEATURE_KEY });
  const effectiveTier = entitlement.hasWhaleTier ? "whale" : "standard";
  const governance = evaluateGovernance({
    question,
    executionRequest,
    executionEvidence,
    evaluationTimestamp,
    registryPath: governanceRegistryPath,
    policyPath: governancePolicyPath,
    binaryPath: governanceBinaryPath,
  });
  const admissibility = evaluateAdmissibility({ question, domain: resolvedDomain, userTier: effectiveTier, governance });
  const t0 = admissibilityAtT0(question, resolvedDomain, effectiveTier, admissibility);
  const drift = driftFrame(question, resolvedDomain, effectiveTier, { classifierConfidence: classification.confidence });
  const continuity = continuityFrame(question, resolvedDomain, effectiveTier);
  const advisory = advisoryMode(question, resolvedDomain, effectiveTier);
  const whaleGate = entitlement.hasWhaleTier
    ? null
    : {
        error: "stripe_access_denied",
        admissibility: "blocked",
        domain: "authority",
        drift: {
          identity_delta: 0,
          authority_delta: 0,
          admissibility_delta: -0.4,
        },
        message: "Whale Tier required",
      };

  return {
    classification,
    domain: resolvedDomain,
    effectiveTier,
    whaleTier: {
      whale: entitlement.hasWhaleTier,
      customerId: entitlement.customerId,
      detail: entitlement.detail,
    },
    entitlement,
    admissibility,
    governance,
    admissibility_t0: t0,
    drift,
    continuity,
    advisory,
    whaleGate,
  };
}
