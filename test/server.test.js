const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { createDashboardServer, parseDayRange } = require("../server.mjs");
const { tokenHash } = require("../github.mjs");
const { today, shift, endOfDay } = require("../activity.mjs");

function rawRequest(port, method, urlPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on("data", (d) => chunks.push(d));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function startServer(t, opts = {}) {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "ghdash-srv-"));
  const app = createDashboardServer({ cacheDir, enableWarm: false, flushDebounceMs: 20, searchGapMs: 0, log: () => {}, ...opts });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const { port } = app.server.address();
  t.after(async () => {
    await app.shutdown();
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });
  return { port, cacheDir, ...app };
}

test("parseDayRange validates calendar dates and rejects huge spans in O(1)", () => {
  assert.deepEqual(parseDayRange("2026-01-01", "2026-01-01"), { from: "2026-01-01", to: "2026-01-01", span: 1 });
  assert.equal(parseDayRange("2026-02-30", "2026-03-01").error, "bad range");
  assert.equal(parseDayRange("2026-99-99", "2026-99-99").error, "bad range");
  assert.equal(parseDayRange("2026-03-02", "2026-03-01").error, "bad range");
  const t0 = performance.now();
  const huge = parseDayRange("0100-01-01", "9999-12-31");
  assert.match(huge.error, /range over/);
  assert.ok(performance.now() - t0 < 50, "span check must not allocate millions of day strings");
});

test("loopback server blocks DNS rebinding Host headers and allows configured hosts", async (t) => {
  const { port } = await startServer(t, { demo: true });
  const evil = await rawRequest(port, "GET", "/api/auth/status", { Host: `rebind.evil.com:${port}` });
  assert.equal(evil.status, 403);
  const ok = await rawRequest(port, "GET", "/api/auth/status", { Host: `localhost:${port}` });
  assert.equal(ok.status, 200);

  const custom = await startServer(t, { demo: true, allowedHosts: ["dash.internal"] });
  const allowed = await rawRequest(custom.port, "GET", "/api/auth/status", { Host: `dash.internal:${custom.port}` });
  assert.equal(allowed.status, 200);
});

test("POST auth routes reject cross-site Origin, Sec-Fetch-Site, wrong Content-Type, oversized bodies, and bad JSON", async (t) => {
  const { port } = await startServer(t, {
    fetch: async () => new Response(JSON.stringify({ login: "octo" }), { status: 200, headers: { "content-type": "application/json" } }),
  });
  const base = { Host: `localhost:${port}` };

  const wrongCt = await rawRequest(port, "POST", "/api/auth/token", { ...base, "Content-Type": "text/plain" }, '{"token":"ghp_abc"}');
  assert.equal(wrongCt.status, 415);

  const badOrigin = await rawRequest(port, "POST", "/api/auth/token", { ...base, "Content-Type": "application/json", Origin: "https://evil.com" }, '{"token":"ghp_abc"}');
  assert.equal(badOrigin.status, 403);

  const crossSite = await rawRequest(port, "POST", "/api/auth/token", { ...base, "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" }, '{"token":"ghp_abc"}');
  assert.equal(crossSite.status, 403);

  const badJson = await rawRequest(port, "POST", "/api/auth/token", { ...base, "Content-Type": "application/json" }, "{bad");
  assert.equal(badJson.status, 400);

  const tooBig = await rawRequest(port, "POST", "/api/auth/token", { ...base, "Content-Type": "application/json" }, "a".repeat(20 * 1024));
  assert.equal(tooBig.status, 413);

  const good = await rawRequest(port, "POST", "/api/auth/token", { ...base, "Content-Type": "application/json", Origin: `http://localhost:${port}`, "Sec-Fetch-Site": "same-origin" }, '{"token":"ghp_valid123"}');
  assert.equal(good.status, 200);
  assert.match(good.headers["set-cookie"]?.[0] || "", /^ghdash=/);
});

test("DEMO=1 /api/daily validates date ranges and rejects absurd spans", async (t) => {
  const { port } = await startServer(t, { demo: true });
  const bad = await rawRequest(port, "GET", "/api/daily?from=0100-01-01&to=9999-12-31", { Host: `localhost:${port}` });
  assert.equal(bad.status, 400);
});

test("daily caches are isolated per token (no private leak or 404 erasure) and written mode 0600", async (t) => {
  const day = shift(today(), -2);
  const privateItem = {
    number: 77, title: "Secret work", html_url: "https://github.com/org/private/pull/77",
    user: { login: "alice" }, assignees: [], created_at: `${day}T10:00:00Z`, closed_at: `${day}T11:00:00Z`,
    state: "closed", pull_request: { merged_at: `${day}T11:00:00Z` }, repository_url: "https://api.github.com/repos/org/private",
  };
  const fetch = async (url, init) => {
    const auth = init?.headers?.Authorization || "";
    const pathname = new URL(url).pathname;
    if (pathname === "/user") return new Response(JSON.stringify({ login: "alice" }), { status: 200 });
    if (pathname === "/search/issues") {
      const q = decodeURIComponent(new URL(url).searchParams.get("q") || "");
      if (auth === "Bearer tok_owner") {
        return new Response(JSON.stringify({ total_count: 1, incomplete_results: false, items: [privateItem] }), { status: 200 });
      }
      return new Response(JSON.stringify({ total_count: 0, incomplete_results: false, items: [] }), { status: 200 });
    }
    if (pathname.startsWith("/repos/org/private/issues/")) {
      return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    }
    return new Response("{}", { status: 200 });
  };
  const { port, cacheDir, flushAll } = await startServer(t, { ownerToken: "tok_owner", fetch });
  const host = { Host: `localhost:${port}` };

  // Owner fetches day and populates owner's private cache.
  const r1 = await rawRequest(port, "GET", `/api/daily?from=${day}&to=${day}`, host);
  assert.equal(r1.status, 200);
  assert.equal(JSON.parse(r1.body).metrics.prsMerged[day].length, 1);
  await flushAll();

  const ownerFile = path.join(cacheDir, `days-alice-${tokenHash("tok_owner")}.json`);
  assert.equal(fs.statSync(ownerFile).mode & 0o777, 0o600, "day cache file is mode 0600");

  // Second token for same login signs in via cookie.
  const login = await rawRequest(port, "POST", "/api/auth/token", { ...host, "Content-Type": "application/json" }, JSON.stringify({ token: "tok_restricted" }));
  assert.equal(login.status, 200);
  const cookie = login.headers["set-cookie"][0].split(";")[0];

  // Restricted token must NOT see owner's cached private data.
  const cachedOther = await rawRequest(port, "GET", `/api/daily?from=${day}&to=${day}&cached=1`, { ...host, Cookie: cookie });
  assert.equal(cachedOther.status, 200);
  assert.deepEqual(JSON.parse(cachedOther.body).days, []);

  // Restricted token forcing a refresh (which gets 0 + 404 on private repo) must NOT wipe owner's cache.
  const forceOther = await rawRequest(port, "GET", `/api/daily?from=${day}&to=${day}&force=1`, { ...host, Cookie: cookie });
  assert.equal(forceOther.status, 200);
  assert.equal(JSON.parse(forceOther.body).metrics.prsMerged[day].length, 0);

  const ownerAgain = await rawRequest(port, "GET", `/api/daily?from=${day}&to=${day}&cached=1`, host);
  assert.equal(JSON.parse(ownerAgain.body).metrics.prsMerged[day].length, 1, "owner cache remains intact");
});

test("legacy days-<login>.json migrates once into owner token-scoped cache with mode 0600", async (t) => {
  const day = shift(today(), -2);
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "ghdash-mig-"));
  const settledAt = endOfDay(day).getTime() + 1000;
  const legacy = { days: {}, fetchedAt: {}, emptyAt: {} };
  for (const m of ["issuesOpened", "issuesClosed", "prsOpened", "prsMerged"]) {
    legacy.days[`${m}:${day}`] = m === "prsMerged" ? [{ repo: "a/b", number: 9, title: "Old", url: "u", merged_at: `${day}T12:00:00Z` }] : [];
    legacy.fetchedAt[`${m}:${day}`] = settledAt;
  }
  fs.writeFileSync(path.join(cacheDir, "days-alice.json"), JSON.stringify(legacy));
  const app = createDashboardServer({
    cacheDir, enableWarm: false, flushDebounceMs: 20, ownerToken: "tok_owner", log: () => {},
    fetch: async () => new Response(JSON.stringify({ login: "alice" }), { status: 200 }),
  });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const { port } = app.server.address();
  t.after(async () => { await app.shutdown(); fs.rmSync(cacheDir, { recursive: true, force: true }); });

  const r = await rawRequest(port, "GET", `/api/daily?from=${day}&to=${day}&cached=1`, { Host: `localhost:${port}` });
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(r.body).metrics.prsMerged[day][0].number, 9);
  await app.flushAll();
  const migrated = path.join(cacheDir, `days-alice-${tokenHash("tok_owner")}.json`);
  assert.ok(fs.existsSync(migrated));
  assert.equal(fs.statSync(migrated).mode & 0o777, 0o600);
});

test("live 1->0 reviewRequests transition returns 200 with verifying instead of 500", async (t) => {
  let rrEmpty = false;
  const prNode = (n) => ({
    number: n, title: `PR ${n}`, url: `https://github.com/a/b/pull/${n}`, createdAt: "2026-12-18T10:00:00Z", updatedAt: "2026-12-18T10:00:00Z",
    isDraft: false, reviewDecision: null, mergeable: "MERGEABLE", headRefName: "feat", baseRefName: "main", additions: 1, deletions: 0,
    repository: { nameWithOwner: "a/b" }, labels: { nodes: [] }, statusCheckRollup: null, closingIssuesReferences: { nodes: [] }, reviewRequests: { nodes: [] },
  });
  const fetch = async (url, init) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/user") return new Response(JSON.stringify({ login: "alice" }), { status: 200 });
    const body = JSON.parse(init.body);
    const q = body.variables?.q || "";
    if (q.includes("review-requested:")) {
      const nodes = rrEmpty ? [] : [prNode(50)];
      return new Response(JSON.stringify({ data: { search: { issueCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes } } }), { status: 200 });
    }
    if (q.includes("author:alice is:pr")) {
      return new Response(JSON.stringify({ data: { search: { issueCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [prNode(10)] } } }), { status: 200 });
    }
    return new Response(JSON.stringify({ data: { search: { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } }), { status: 200 });
  };
  const { port } = await startServer(t, { ownerToken: "tok_live", fetch });
  const host = { Host: `localhost:${port}` };

  const first = JSON.parse((await rawRequest(port, "GET", "/api/live", host)).body);
  assert.equal(first.reviewRequests.length, 1);
  assert.equal(first.prs.length, 1);

  rrEmpty = true;
  const secondRes = await rawRequest(port, "GET", "/api/live", host);
  assert.equal(secondRes.status, 200, "doubtedEmpty on one list must not 500 the endpoint");
  const second = JSON.parse(secondRes.body);
  assert.equal(second.prs.length, 1, "other lists still update cleanly");
  assert.equal(second.reviewRequests.length, 1, "holds previous reviewRequests while verifying");
  assert.deepEqual(second.verifying, ["reviewRequests"]);

  const third = JSON.parse((await rawRequest(port, "GET", "/api/live", host)).body);
  assert.equal(third.reviewRequests.length, 0, "second empty poll confirms zero");
  assert.equal(third.verifying, undefined);
});

test("large JSON responses are gzipped when client sends Accept-Encoding: gzip", async (t) => {
  const { port } = await startServer(t, { demo: true });
  const to = today(), from = shift(to, -29);
  const res = await rawRequest(port, "GET", `/api/daily?from=${from}&to=${to}`, { Host: `localhost:${port}`, "Accept-Encoding": "gzip" });
  assert.equal(res.status, 200);
  assert.equal(res.headers["content-encoding"], "gzip");
  const decoded = JSON.parse(zlib.gunzipSync(res.body).toString("utf8"));
  assert.equal(decoded.days.length, 30);
});

test("Host credential smuggling, malformed URLs, LAN loopback rebinding, and non-object/non-string JSON payloads are safely rejected", async (t) => {
  const { port } = await startServer(t, { demo: true });
  const credHost = await rawRequest(port, "GET", "/api/auth/status", { Host: `localhost:123@evil.com` });
  assert.equal(credHost.status, 403);

  const badUrl = await rawRequest(port, "GET", "//[::1", { Host: `localhost:${port}` });
  assert.equal(badUrl.status, 400);

  const lan = await startServer(t, {
    host: "0.0.0.0",
    ownerToken: "tok_owner",
    fetch: async () => new Response(JSON.stringify({ login: "alice" }), { status: 200 }),
  });
  const foreignHost = await rawRequest(lan.port, "GET", "/api/auth/status", { Host: `rebind.evil.com:${lan.port}` });
  assert.equal(foreignHost.status, 200);
  assert.equal(JSON.parse(foreignHost.body).loggedIn, false, "foreign Host must not inherit loopback ownerToken even on HOST=0.0.0.0");

  const nullJson = await rawRequest(lan.port, "POST", "/api/auth/token", { Host: `localhost:${lan.port}`, "Content-Type": "application/json" }, "null");
  assert.equal(nullJson.status, 400);

  const arrayToken = await rawRequest(lan.port, "POST", "/api/auth/token", { Host: `localhost:${lan.port}`, "Content-Type": "application/json" }, '{"token":["abc"]}');
  assert.equal(arrayToken.status, 400);
});
