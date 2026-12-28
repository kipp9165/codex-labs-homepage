import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const TRUSTED_ORIGIN = "https://codex-labs-homepage-d848.onrender.com";
const IDENTITY_ORIGIN = "https://identity.example.test";

async function loadPage(path, { origin = TRUSTED_ORIGIN, configuredOrigin = TRUSTED_ORIGIN, responses = [] } = {}) {
  const html = await readFile(new URL(`../../${path}`, import.meta.url), "utf8");
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  const nodes = new Map();
  for (const id of ["qa-status", "qa-output", "qa-response", "qa-domain", "qa-admissibility",
    "qa-drift", "qa-timestamp", "whale-priority-banner", "access-reference", "access-reference-status"]) {
    nodes.set(id, { textContent: "", hidden: false, classList: { toggle() {} } });
  }
  const button = { disabled: false };
  let submit;
  const form = {
    querySelector: () => button,
    addEventListener: (_event, handler) => { submit = handler; },
  };
  nodes.set("qa-form", form);
  const requests = [];
  const redirects = [];
  const context = {
    URL,
    URLSearchParams,
    console: { log() {} },
    document: {
      getElementById: (id) => nodes.get(id),
      querySelector: () => configuredOrigin === null ? null : { content: configuredOrigin },
    },
    window: {
      location: { origin, search: "", pathname: "/qa.html", assign: (url) => redirects.push(url) },
      history: { replaceState() {} },
    },
    FormData: class {
      get(key) {
        return { question: "Explain governance", domain: "auto", user_tier: "whale" }[key];
      }
    },
    fetch: async (url, options) => {
      requests.push({ url, options });
      const response = responses.shift();
      assert.ok(response, `Unexpected request ${url}`);
      return { ok: response.ok, json: async () => response.body };
    },
  };
  vm.runInNewContext(script, context);
  return {
    submit: () => submit({ preventDefault() {} }),
    requests,
    redirects,
    nodes,
  };
}

for (const path of ["qa.html", "public/qa.html"]) {
  test(`${path} rejects untrusted or malformed configured origins`, async () => {
    for (const configuredOrigin of [
      null,
      "http://codex-labs-homepage-d848.onrender.com",
      "https://attacker.example",
      `${TRUSTED_ORIGIN}.attacker.example`,
      `${TRUSTED_ORIGIN}/unexpected`,
      `https://user@codex-labs-homepage-d848.onrender.com`,
    ]) {
      const page = await loadPage(path, { configuredOrigin });
      await page.submit();
      assert.equal(page.requests.length, 0);
      assert.equal(page.redirects.length, 0);
    }
  });

  test(`${path} redirects other origins to the fixed trusted Q/A page`, async () => {
    const page = await loadPage(path, { origin: "https://attacker.example" });
    await page.submit();
    assert.deepEqual(page.redirects, [`${TRUSTED_ORIGIN}/qa.html`]);
    assert.equal(page.requests.length, 0);
  });

  test(`${path} sends CSRF proof and redirects denied users to the server's OIDC login`, async () => {
    const page = await loadPage(path, {
      responses: [
        { ok: true, body: { csrfToken: "csrf-value" } },
        { ok: false, body: { error: "stripe_access_denied" } },
        { ok: true, body: { authorizationUrl: `${IDENTITY_ORIGIN}/authorize?state=example` } },
      ],
    });
    await page.submit();
    assert.deepEqual(page.requests.map(({ url }) => url), [
      `${TRUSTED_ORIGIN}/api/whale/auth/csrf`,
      `${TRUSTED_ORIGIN}/api/qa`,
      `${TRUSTED_ORIGIN}/api/whale/auth/login`,
    ]);
    assert.equal(page.requests[1].options.headers["X-CSRF-Token"], "csrf-value");
    assert.equal(page.requests[2].options.headers["X-CSRF-Token"], "csrf-value");
    assert.deepEqual(page.redirects, [`${IDENTITY_ORIGIN}/authorize?state=example`]);
  });

  test(`${path} does not redirect to non-HTTPS login destinations`, async () => {
    const page = await loadPage(path, {
      responses: [
        { ok: true, body: { csrfToken: "csrf-value" } },
        { ok: false, body: { error: "stripe_access_denied" } },
        { ok: true, body: { authorizationUrl: "javascript:alert(1)" } },
      ],
    });
    await page.submit();
    assert.equal(page.redirects.length, 0);
    assert.match(page.nodes.get("qa-status").textContent, /unavailable/i);
  });

  test(`${path} preserves authenticated Q/A response rendering`, async () => {
    const page = await loadPage(path, {
      responses: [
        { ok: true, body: { csrfToken: "csrf-value" } },
        { ok: true, body: { response: "answer", domain: "authority", admissibility: "allowed", whale_priority: true } },
      ],
    });
    await page.submit();
    assert.equal(page.nodes.get("qa-response").textContent, "answer");
    assert.equal(page.nodes.get("whale-priority-banner").hidden, false);
    assert.equal(page.redirects.length, 0);
  });
}
