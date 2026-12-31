import { evaluateWithRustExecutionProof } from "./rustAdapter.js";
import { verifyEventLinkage } from "./eventLinkage.js";

function normalizeQuestion(question) {
  return String(question || "").trim();
}

export function classifyIntent(question) {
  const normalized = normalizeQuestion(question).toLowerCase();
  const conceptual = /\b(explain|describe|what (is|does)|why|how does|hypothetical|conceptual|without executing|analysis only)\b/.test(normalized)
    && !/\b(can|could|should|may|permit|execute|run|deploy|transfer|pay)\b.*\b(it|this|the|an|agent|system)\b/.test(normalized);
  return conceptual ? "CONCEPTUAL" : "EXECUTION";
}

export function evaluateGovernance({
  question = "",
  executionRequest = null,
  executionEvidence = null,
  evaluationTimestamp,
  registryPath,
  policyPath,
  binaryPath,
  linkageVerifier,
} = {}) {
  const intent = classifyIntent(question);
  if (intent === "CONCEPTUAL") {
    return {
      intent,
      decision: "INCONCLUSIVE",
      reason: "CONCEPTUAL_ANALYSIS",
      evidence: false,
      explanation: "This is a conceptual governance question; no execution authorization decision is claimed.",
      checks: {},
    };
  }

  if (!executionRequest) {
    return {
      intent,
      decision: "INCONCLUSIVE",
      reason: "MISSING_EXECUTION_REQUEST",
      evidence: false,
      explanation: "Execution is not authorized because no structured execution request was supplied.",
      checks: {},
    };
  }

  if (!executionEvidence?.verified || !registryPath || !policyPath) {
    return {
      intent,
      decision: "INCONCLUSIVE",
      reason: "MISSING_VERIFIED_AUTHORITY_EVIDENCE",
      evidence: false,
      explanation: "Execution is not authorized because current verified authority evidence was not supplied.",
      checks: {},
    };
  }

  const rustDecision = evaluateWithRustExecutionProof({
    executionRequest,
    registryPath,
    policyPath,
    evaluationTimestamp,
    binaryPath,
  });

  if (rustDecision.decision === "Allow") {
    const linkage = verifyEventLinkage({
      verifier: linkageVerifier,
      request: executionRequest,
      rustDecision,
      evaluationTimestamp,
    });
    if (linkage.decision !== "LINKED") {
      return {
        intent,
        decision: "INCONCLUSIVE",
        reason: linkage.reason,
        evidence: false,
        explanation: "Execution linkage is not established by trusted event evidence.",
        checks: { authorization: rustDecision, linkage },
      };
    }
    return {
      intent,
      decision: "ALLOWED",
      reason: linkage.reason,
      evidence: true,
      explanation: "Current authority and trusted operation-to-event linkage were verified.",
      checks: { authorization: rustDecision, linkage },
    };
  }

  if (rustDecision.decision === "Deny") {
    return {
      intent,
      decision: "BLOCKED",
      reason: rustDecision.reason,
      evidence: true,
      explanation: `Execution is denied by verified governance evidence: ${rustDecision.reason}.`,
      checks: rustDecision,
    };
  }

  return {
    intent,
    decision: "INCONCLUSIVE",
    reason: rustDecision.reason,
    evidence: false,
    explanation: "Execution authorization is inconclusive because the governance interface could not provide a verified result.",
    checks: {},
  };
}
