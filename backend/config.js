import { resolveStripeSecretKey } from "./stripeClient.js";

const DEFAULT_RENDER_ORIGIN = "https://codex-labs-homepage.onrender.com";
const DEFAULT_QA_PRODUCT_NAME = "Codex Q/A v2.0 — Universal Constitutional Responder";
const DEFAULT_WHALE_TIER_PRICE_ID = "price_1U9rqvHb9mVEJOcYEy7wzqYc";

const { sanitizedKey: stripeSecretKey, validationError: stripeSecretKeyError } = resolveStripeSecretKey(
  process.env.STRIPE_SECRET_KEY,
  { logSanitization: true },
);

function parsePort(value, fallback = 3000) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const config = {
  baserowApiKey: process.env.BASEROW_API_KEY || process.env.BASEROW_API_TOKEN || "",
  baserowWhaleTableId: process.env.BASEROW_WHALE_TABLE_ID || process.env.BASEROW_SIGNAL_WHALE_TABLE_ID || "",
  baserowTableId: process.env.BASEROW_TABLE_ID || "",
  baserowBaseUrl: process.env.BASEROW_BASE_URL || process.env.BASEROW_API_BASE || "https://api.baserow.io",
  stripeSecretKey,
  stripeSecretKeyError,
  stripeAllowDebugEnabled: process.env.DEBUG_STRIPE_ALLOW === "1" || process.env.DEBUG_STRIPE_ALLOW === "true",
  stripeProductName: process.env.STRIPE_QA_PRODUCT_NAME || DEFAULT_QA_PRODUCT_NAME,
  whaleTierPriceId: process.env.WHALE_TIER_PRICE_ID || DEFAULT_WHALE_TIER_PRICE_ID,
  whaleActivationCustomerId: process.env.WHALE_ACTIVATION_CUSTOMER_ID || "",
  whaleBypassReference: process.env.WHALE_BYPASS_REFERENCE || "",
  whaleSessionSecret: process.env.WHALE_SESSION_SECRET || "",
  renderPort: parsePort(process.env.PORT || process.env.RENDER_PORT, 3000),
  renderOrigin: process.env.RENDER_EXTERNAL_URL || process.env.QA_RENDER_ORIGIN || DEFAULT_RENDER_ORIGIN,
};

export default config;
export {
  DEFAULT_QA_PRODUCT_NAME,
  DEFAULT_RENDER_ORIGIN,
  DEFAULT_WHALE_TIER_PRICE_ID,
  config,
};
