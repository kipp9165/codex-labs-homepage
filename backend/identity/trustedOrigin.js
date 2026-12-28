export const TRUSTED_QA_ORIGIN = "https://codex-labs-homepage-d848.onrender.com";

export function resolveTrustedQaOrigin(value) {
  if (typeof value !== "string" || !value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:"
      || url.username
      || url.password
      || url.pathname !== "/"
      || url.search
      || url.hash
      || url.origin !== value
      || url.origin !== TRUSTED_QA_ORIGIN) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}
