import config from "../config.js";
import { createStripeClient } from "../stripeClient.js";
import { createHmac, timingSafeEqual } from "node:crypto";

const STRIPE_API_VERSION = "2024-06-20";
const WHALE_TIER_FEATURE_KEY = "whale_tier_access";

function normalizeString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function createResolvedStripeClient(runtimeConfig = config) {
  if (runtimeConfig.stripeSecretKeyError || !runtimeConfig.stripeSecretKey) {
    return null;
  }

  return createStripeClient(runtimeConfig.stripeSecretKey, { apiVersion: STRIPE_API_VERSION });
}

function getStripeConfigurationDetail(runtimeConfig = config) {
  return runtimeConfig.stripeSecretKeyError || "stripe_not_configured";
}

function summarizeEntitlement(entitlement) {
  const featureId = typeof entitlement.feature === "string"
    ? entitlement.feature
    : entitlement.feature?.id;
  const featureLookupKey = typeof entitlement.feature === "string"
    ? ""
    : entitlement.feature?.lookup_key || "";

  return {
    id: entitlement.id,
    lookupKey: entitlement.lookup_key || "",
    featureId: featureId || "",
    featureLookupKey,
  };
}

function summarizeSubscription(subscription) {
  if (!subscription) {
    return null;
  }

  const items = Array.isArray(subscription.items?.data) ? subscription.items.data : [];

  return {
    id: subscription.id || "",
    status: subscription.status || "",
    metadata: subscription.metadata || {},
    priceIds: items.map((item) => item.price?.id).filter(Boolean),
    priceLookupKeys: items.map((item) => item.price?.lookup_key).filter(Boolean),
    productIds: items
      .map((item) => (typeof item.price?.product === "string" ? item.price.product : item.price?.product?.id))
      .filter(Boolean),
  };
}

async function retrieveSubscriptionCustomerId(stripe, subscriptionId) {
  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  return typeof subscription.customer === "string" ? subscription.customer : subscription.customer?.id || "";
}

async function listCustomerSubscriptions(stripe, customerId) {
  const subscriptions = await stripe.subscriptions.list({
    customer: customerId,
    limit: 100,
    status: "all",
    expand: ["data.items.data.price"],
  });

  return subscriptions.data;
}

async function listAllActiveEntitlements(stripe, customerId) {
  const entitlements = { data: [] };

  for await (const entitlement of stripe.entitlements.activeEntitlements.list({
    customer: customerId,
  })) {
    entitlements.data.push(entitlement);
  }

  return entitlements;
}

function resolveEntitlementLookupState(entitlements, featureKey) {
  const entitlementLookupKeys = entitlements.data
    .map((entitlement) => entitlement.lookup_key)
    .filter(Boolean);
  const hasWhaleTier = entitlements.data.some(
    (entitlement) => entitlement.lookup_key === featureKey,
  );
  const matchedEntitlements = entitlements.data
    .filter((entitlement) => entitlement.lookup_key === featureKey)
    .map(summarizeEntitlement);

  return {
    hasWhaleTier,
    entitlementLookupKeys,
    matchedEntitlements,
  };
}

async function resolveSubscriptionSummary(stripe, customerId, preferredSubscriptionId = "") {
  const normalizedSubscriptionId = normalizeString(preferredSubscriptionId);

  if (normalizedSubscriptionId.startsWith("sub_")) {
    try {
      const subscription = await stripe.subscriptions.retrieve(normalizedSubscriptionId, {
        expand: ["items.data.price"],
      });
      const subscriptionCustomerId = typeof subscription.customer === "string"
        ? subscription.customer
        : subscription.customer?.id || "";

      if (subscriptionCustomerId === customerId) {
        return summarizeSubscription(subscription);
      }
    } catch (error) {
      console.error("[WhaleTier] Error fetching preferred subscription", error);
    }
  }

  const subscriptions = await listCustomerSubscriptions(stripe, customerId);
  const prioritizedSubscription = subscriptions.find((subscription) => subscription.status === "active")
    || subscriptions.find((subscription) => subscription.status === "trialing")
    || subscriptions[0];

  return summarizeSubscription(prioritizedSubscription);
}

export async function resolveStripeCustomerId({
  verifiedEntitlement = null,
} = {}, runtimeConfig = config, stripeClient = createResolvedStripeClient(runtimeConfig)) {
  const customerId = normalizeString(verifiedEntitlement?.customerId);
  if (!customerId.startsWith("cus_") || !stripeClient) {
    return "";
  }
  return customerId;
}

export async function getWhaleTierAccessState(
  customerId,
  { subscriptionId = "", featureKey = WHALE_TIER_FEATURE_KEY } = {},
  runtimeConfig = config,
  stripeClient = createResolvedStripeClient(runtimeConfig),
) {
  const normalizedCustomerId = normalizeString(customerId);
  const normalizedRequestedFeatureKey = normalizeString(featureKey);
  const normalizedFeatureKey = normalizedRequestedFeatureKey || WHALE_TIER_FEATURE_KEY;
  if (!normalizedRequestedFeatureKey) {
    console.log("[WhaleTier] Short-circuit: missing featureKey, using fallback", {
      featureKey,
      fallbackFeatureKey: normalizedFeatureKey,
      customerId: normalizedCustomerId,
    });
  }
  if (!stripeClient) {
    console.log("[WhaleTier] Short-circuit: stripeKey missing", {
      customerId: normalizedCustomerId,
      featureKey: normalizedFeatureKey,
      stripeKeyPresent: Boolean(runtimeConfig?.stripeSecretKey),
      stripeKeyEnvPresent: Boolean(process.env.STRIPE_SECRET_KEY),
      detail: getStripeConfigurationDetail(runtimeConfig),
    });
    console.error("[WhaleTier]", getStripeConfigurationDetail(runtimeConfig));
    return {
      hasWhaleTier: false,
      customerId: normalizedCustomerId,
      entitlement_lookup_keys: [],
      matchedEntitlements: [],
      subscription: null,
      detail: getStripeConfigurationDetail(runtimeConfig),
    };
  }

  if (!normalizedCustomerId) {
    console.log("[WhaleTier] Short-circuit: missing customerId", {
      customerId,
      featureKey: normalizedFeatureKey,
    });
    console.error("[WhaleTier] Missing customerId");
    return {
      hasWhaleTier: false,
      customerId: "",
      entitlement_lookup_keys: [],
      matchedEntitlements: [],
      subscription: null,
      detail: "missing_customer_id",
    };
  }

  try {
    console.log("[WhaleTier] Calling ActiveEntitlements.list()", {
      customerId: normalizedCustomerId,
      featureKey: normalizedFeatureKey,
      stripeKeyPresent: Boolean(runtimeConfig?.stripeSecretKey),
      stripeKeyEnvPresent: Boolean(process.env.STRIPE_SECRET_KEY),
    });
    const entitlements = await listAllActiveEntitlements(stripeClient, normalizedCustomerId);
    const entitlementState = resolveEntitlementLookupState(entitlements, normalizedFeatureKey);
    const subscription = await resolveSubscriptionSummary(stripeClient, normalizedCustomerId, subscriptionId);

    console.log(
      `[WhaleTier] customer=${normalizedCustomerId} hasWhaleTier=${entitlementState.hasWhaleTier} entitlementCount=${entitlementState.matchedEntitlements.length}`,
    );

    return {
      hasWhaleTier: entitlementState.hasWhaleTier,
      customerId: normalizedCustomerId,
      entitlement_lookup_keys: entitlementState.entitlementLookupKeys,
      matchedEntitlements: entitlementState.matchedEntitlements,
      subscription,
      detail: "entitlements_checked",
    };
  } catch (error) {
    console.error("[WhaleTier] Error fetching entitlements", error);
    return {
      hasWhaleTier: false,
      customerId: normalizedCustomerId,
      entitlement_lookup_keys: [],
      matchedEntitlements: [],
      subscription: null,
      detail: error instanceof Error ? error.message : "whale_tier_lookup_failed",
    };
  }
}

export async function resolveWhaleTierAccessState(
  accessContext = {},
  { featureKey = WHALE_TIER_FEATURE_KEY } = {},
  runtimeConfig = config,
) {
  // Client-provided customer IDs, emails, subscription IDs, and access references
  // are never entitlement proof. This resolver is used only by explicitly
  // authenticated server-session code.
  if (!accessContext?.verifiedEntitlement?.customerId) {
    return {
      hasWhaleTier: false,
      customerId: "",
      entitlement_lookup_keys: [],
      matchedEntitlements: [],
      subscription: null,
      detail: "authenticated_entitlement_required",
    };
  }
  const stripeClient = createResolvedStripeClient(runtimeConfig);
  const resolvedCustomerId = accessContext.verifiedEntitlement.customerId;
  return getWhaleTierAccessState(
    resolvedCustomerId,
    {
      subscriptionId: accessContext.subscriptionId,
      featureKey,
    },
    runtimeConfig,
    stripeClient,
  );
}

function parseCookieHeader(cookieHeader = "") {
  const cookies = {};
  for (const segment of String(cookieHeader).split(";")) {
    const separator = segment.indexOf("=");
    if (separator < 0) continue;
    const name = segment.slice(0, separator).trim();
    const value = segment.slice(separator + 1).trim();
    if (name) cookies[name] = decodeURIComponent(value);
  }
  return cookies;
}

function verifyWhaleSessionToken(token, secret) {
  if (!token || !secret) return null;
  const separator = token.lastIndexOf(".");
  if (separator <= 0) return null;

  const payloadEncoded = token.slice(0, separator);
  const signatureEncoded = token.slice(separator + 1);
  const expected = createHmac("sha256", secret).update(payloadEncoded).digest("base64url");
  const supplied = Buffer.from(signatureEncoded);
  const calculated = Buffer.from(expected);
  if (supplied.length !== calculated.length || !timingSafeEqual(supplied, calculated)) {
    return null;
  }

  try {
    const payload = JSON.parse(Buffer.from(payloadEncoded, "base64url").toString("utf8"));
    const customerId = normalizeString(payload.customerId);
    const expiresAt = Number(payload.expiresAt);
    if (!customerId.startsWith("cus_") || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      return null;
    }
    return { customerId, expiresAt };
  } catch (_error) {
    return null;
  }
}

export function createWhaleSessionToken({ customerId, expiresAt }, secret) {
  if (!secret) throw new Error("WHALE_SESSION_SECRET is required");
  const normalizedCustomerId = normalizeString(customerId);
  if (!normalizedCustomerId.startsWith("cus_") || !Number.isFinite(Number(expiresAt))) {
    throw new Error("A valid authenticated customer ID is required");
  }
  const payloadEncoded = Buffer.from(JSON.stringify({
    customerId: normalizedCustomerId,
    expiresAt: Number(expiresAt),
  })).toString("base64url");
  const signature = createHmac("sha256", secret).update(payloadEncoded).digest("base64url");
  return `${payloadEncoded}.${signature}`;
}

export async function resolveAuthenticatedWhaleTierStatus(
  request,
  { featureKey = WHALE_TIER_FEATURE_KEY } = {},
  runtimeConfig = config,
) {
  if (request?.authenticatedWhaleEntitlement?.customerId) {
    return resolveWhaleTierAccessState(
      { verifiedEntitlement: request.authenticatedWhaleEntitlement },
      { featureKey },
      runtimeConfig,
    );
  }

  const authorization = typeof request?.headers?.authorization === "string"
    ? request.headers.authorization
    : "";
  const bearerMatch = authorization.match(/^Bearer\s+(.+)$/i);
  const cookieToken = parseCookieHeader(request?.headers?.cookie).codex_whale_session;
  const token = bearerMatch?.[1]?.trim() || cookieToken || "";
  const verifiedEntitlement = verifyWhaleSessionToken(token, runtimeConfig.whaleSessionSecret);
  if (!verifiedEntitlement) {
    return resolveWhaleTierAccessState(
      {},
      { featureKey },
      runtimeConfig,
    );
  }

  return resolveWhaleTierAccessState(
    { verifiedEntitlement },
    { featureKey },
    runtimeConfig,
  );
}

export async function checkWhaleTier(
  customerId,
  featureKey = WHALE_TIER_FEATURE_KEY,
  runtimeConfig = config,
) {
  const normalizedCustomerId = normalizeString(customerId);
  const normalizedFeatureKey = normalizeString(featureKey);
  const userTier = runtimeConfig?.userTier || "unknown";
  console.log("[WhaleTier] Starting entitlement check", {
    customerId: normalizedCustomerId,
    featureKey: normalizedFeatureKey || WHALE_TIER_FEATURE_KEY,
    userTier,
    stripeKeyPresent: !!process.env.STRIPE_SECRET_KEY,
  });

  if (!normalizedCustomerId) {
    console.log("[WhaleTier] Short-circuit: missing customerId", {
      customerId,
      featureKey: normalizedFeatureKey || WHALE_TIER_FEATURE_KEY,
      userTier,
    });
  }

  if (!normalizedFeatureKey) {
    console.log("[WhaleTier] Short-circuit: missing featureKey, using fallback block", {
      featureKey,
      fallbackFeatureKey: WHALE_TIER_FEATURE_KEY,
      userTier,
    });
  }

  if (!runtimeConfig?.stripeSecretKey) {
    console.log("[WhaleTier] Short-circuit: stripeKey missing", {
      customerId: normalizedCustomerId,
      featureKey: normalizedFeatureKey || WHALE_TIER_FEATURE_KEY,
      userTier,
      stripeKeyPresent: !!process.env.STRIPE_SECRET_KEY,
    });
  }

  const entitlementState = await getWhaleTierAccessState(
    customerId,
    { featureKey },
    runtimeConfig,
  );
  if (!entitlementState.hasWhaleTier) {
    console.log("[WhaleTier] Short-circuit: cached false / user_tier mismatch / fallback block", {
      customerId: entitlementState.customerId || normalizedCustomerId,
      featureKey: normalizedFeatureKey || WHALE_TIER_FEATURE_KEY,
      userTier,
      detail: entitlementState.detail,
    });
  }
  return entitlementState.hasWhaleTier;
}

export { WHALE_TIER_FEATURE_KEY };
