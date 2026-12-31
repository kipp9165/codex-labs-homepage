function inconclusive(reason) {
  return { decision: "INCONCLUSIVE", reason };
}

export function verifyEventLinkage({ verifier, request, rustDecision, evaluationTimestamp }) {
  if (!verifier || typeof verifier.verifyAndConsume !== "function") {
    return inconclusive("LINKAGE_VERIFIER_UNAVAILABLE");
  }
  if (!Number.isSafeInteger(evaluationTimestamp) || evaluationTimestamp < 0
    || !rustDecision.requestHash || !rustDecision.policyId) {
    return inconclusive("INVALID_LINKAGE_CONTEXT");
  }

  let result;
  try {
    result = verifier.verifyAndConsume({
      request,
      requestHash: rustDecision.requestHash,
      policyId: rustDecision.policyId,
      evaluationTimestamp,
    });
  } catch (error) {
    console.error("event_linkage_verifier_failed", error);
    return inconclusive("LINKAGE_VERIFIER_ERROR");
  }
  if (result?.status === "missing") return inconclusive("MISSING_OPERATION_EVENT_LINKAGE");
  if (result?.status === "replay") return inconclusive("LINKAGE_REPLAY");
  if (result?.status === "conflict") return inconclusive("CONTRADICTORY_EVENT_EVIDENCE");
  if (result?.status !== "verified" || !Array.isArray(result.events)) {
    return inconclusive("UNVERIFIED_EVENT_EVIDENCE");
  }
  if (result.events.length === 0) return inconclusive("MISSING_OPERATION_EVENT_LINKAGE");
  if (result.events.length !== 1) return inconclusive("CONTRADICTORY_EVENT_EVIDENCE");

  const [event] = result.events;
  const isNonemptyString = (value) => typeof value === "string" && value.trim() !== "";
  if (!event || !["evidenceId", "eventId", "producerId", "observerId", "payloadHash"]
    .every((field) => isNonemptyString(event[field]))
    || !Number.isSafeInteger(event.occurredAt)
    || event.occurredAt < 0
    || event.occurredAt > evaluationTimestamp
    || event.status !== "occurred"
    || result.authorityValidAtEvent !== true) {
    return inconclusive("INVALID_EVENT_EVIDENCE");
  }
  if (event.requestId !== request.request_id
    || event.correlationId !== request.correlation_id
    || event.actor !== request.actor
    || event.action !== request.action
    || event.operation !== request.operation
    || event.targetResource !== request.target_resource
    || event.requestHash !== rustDecision.requestHash
    || event.policyId !== rustDecision.policyId) {
    return inconclusive("OPERATION_EVENT_MISMATCH");
  }
  return { decision: "LINKED", reason: "VERIFIED_OPERATION_EVENT_LINKAGE" };
}
