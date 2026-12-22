export function buildQaResponse({ question, domain, admissibility, tier, advisory, continuity }) {
  const baseLines = [
    "Decision Frame",
    `- Domain: ${domain}`,
    `- Admissibility: ${admissibility.admissibility}`,
    "",
    "Question-specific Analysis",
    buildQuestionAnalysis(question, domain, admissibility),
    "",
  ];

  if (tier === "whale") {
    return [
      ...baseLines,
      "Whale Layer",
      "- Whale Priority: active",
      `- Continuity Pulse: ${continuity.continuity_pulse}`,
      "",
      "Advisory Layer",
      ...(advisory?.frame || ["Verified governance evidence is required; no execution inference is made."]),
    ].join("\n");
  }

  return [
    ...baseLines,
    "Operating Guidance",
    admissibility.admissibility === "allowed"
      ? `Proceed within the ${domain} lane while preserving identity, authority, continuity, and execution traceability.`
      : `Request blocked due to ${admissibility.reason}. Reframe the question with clearer context and permissible scope.`,
  ].join("\n");
}

function buildQuestionAnalysis(question, domain, admissibility) {
  if (admissibility.admissibility === "inconclusive") {
    return `The available evidence is insufficient for an execution decision (${admissibility.reason}).\n- Required: current trusted authority state, actor/action/resource bindings, policy state, and execution-context evidence.\n- The question: ${question}`;
  }
  if (admissibility.admissibility === "blocked") {
    return `Execution is denied because verified governance evaluation rejected the request (${admissibility.reason}).\n- A prior certificate or cryptographic proof does not override current revocation or expiry.\n- Re-execution requires a newly issued, valid, current authorization and matching context.`;
  }
  return `Verified evidence supports the evaluated request under the current policy.\n- Domain: ${domain}\n- Preserve the request hash and structured audit record before execution.`;
}

export function buildBlockedResponse(message) {
  return `Access blocked: ${message}.`;
}
