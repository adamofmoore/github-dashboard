import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { promisify } from "node:util";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createLiveSearch } from "./live-search.mjs";
import { startedWork } from "./branches.mjs";
import { demoDaily, demoLive, demoRepos } from "./demo.mjs";
import { createGitHub, tokenHash } from "./github.mjs";
import { createRepoScanner } from "./repos.mjs";
import Dates from "./public/dates.js";
import { createActivity, daysBetween, shift, today, wireDaily, pruneCache } from "./activity.mjs";

const gzip = promisify(zlib.gzip);
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const { MAX_RANGE_DAYS } = Dates;
const WARM_DAYS = MAX_RANGE_DAYS;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const MAX_BODY_BYTES = 16 * 1024;
const MAX_PENDING_DEVICES = 64;
const DEVICE_TIMEOUT_MS = 15 * 1000;
const FLUSH_DEBOUNCE_MS = 3000;
const GZIP_MIN_BYTES = 4096;
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".json": "application/json" };

// Validates YYYY-MM-DD calendar dates and checks the span in O(1) before allocating day keys.
export function parseDayRange(from, to, maxDays = MAX_RANGE_DAYS) {
  const parse = (s) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
    const [y, m, d] = s.split("-").map(Number);
    const ms = Date.UTC(y, m - 1, d);
    const dt = new Date(ms);
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== m || dt.getUTCDate() !== d) return null;
    return ms;
  };
  const fms = parse(from), tms = parse(to);
  if (fms === null || tms === null || fms > tms) return { error: "bad range" };
  const span = Math.round((tms - fms) / 86400000) + 1;
  if (span > maxDays) return { error: `range over ${maxDays} days` };
  return { from, to, span };
}

function hostOf(header) {
  if (!header) return "";
  const h = String(header).trim();
  if (!h || /[\s/@?#\\]/.test(h)) return "";
  try {
    const u = new URL(`http://${h}`);
    if (u.username || u.password || u.pathname !== "/" || u.search || u.hash) return "";
    return u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch { return ""; }
}

function safePart(s) { return String(s || "user").replace(/[^a-zA-Z0-9._-]/g, "_"); }

async function writeAtomic(file, content, mode = 0o600) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await fs.promises.writeFile(tmp, content, { mode });
  await fs.promises.rename(tmp, file);
}

function writeAtomicSync(file, content, mode = 0o600) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, content, { mode });
  fs.renameSync(tmp, file);
}

export function createDashboardServer({
  host = process.env.HOST || "127.0.0.1",
  clientId = process.env.GITHUB_CLIENT_ID || "",
  cacheDir = path.join(ROOT, "cache"),
  publicDir = path.join(ROOT, "public"),
  demo = process.env.DEMO === "1",
  ownerToken = "",
  allowedHosts = (process.env.ALLOWED_HOSTS || "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean),
  fetch: fetchImpl = globalThis.fetch,
  log = (m) => console.log(m),
  enableWarm = !demo,
  repoRoots = (process.env.REPO_ROOTS || "~,~/Studio").split(",").map((r) => r.trim().replace(/^~/, process.env.HOME || "")).filter(Boolean),
  repoSkip = new Set(["node_modules", "Library", ".worktrees", "worktrees", ".git", "Downloads", "Applications", "Movies", "Music", "Pictures", ...(process.env.REPO_SKIP || "Dropbox (Personal),TrainerRoad Dropbox").split(",").map((x) => x.trim()).filter(Boolean)]),
  flushDebounceMs = FLUSH_DEBOUNCE_MS,
  searchGapMs,
} = {}) {
  const sessionsFile = path.join(cacheDir, "sessions.json");
  const ownerHash = ownerToken ? tokenHash(ownerToken) : "";
  const strictHost = LOOPBACK_HOSTS.has(host.toLowerCase());
  const allowedHostSet = new Set([...LOOPBACK_HOSTS, ...allowedHosts]);
  fs.mkdirSync(cacheDir, { recursive: true });

  // ---------- per-token GitHub clients (github.mjs) ----------
  const { client, laneFor, drop } = createGitHub({ fetch: fetchImpl, log, searchGapMs });

  // ---------- sessions ----------
  let sessions = {};
  try { sessions = JSON.parse(fs.readFileSync(sessionsFile, "utf8")); } catch {}
  function saveSessions() { writeAtomicSync(sessionsFile, JSON.stringify(sessions), 0o600); }
  function cookie(req, name) { const m = (req.headers.cookie || "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`)); return m ? m[1] : null; }
  function sessionFor(req) {
    const sid = cookie(req, "ghdash");
    if (sid && sessions[sid]) return { ...sessions[sid], sid };
    const ip = req.socket.remoteAddress;
    if (ownerToken && (ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1") && allowedHostSet.has(hostOf(req.headers.host))) return { token: ownerToken, owner: true };
    return null;
  }
  function newSession(res, token, login) {
    const sid = crypto.randomBytes(24).toString("hex");
    sessions[sid] = { token, login, created: new Date().toISOString() };
    saveSessions();
    res.setHeader("Set-Cookie", `ghdash=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 90}`);
  }

  // ---------- device flow ----------
  const pendingDevice = new Map();
  function prunePendingDevices() {
    const now = Date.now();
    for (const [code, p] of pendingDevice) if (p.expiresAt <= now) pendingDevice.delete(code);
  }
  async function deviceStart() {
    prunePendingDevices();
    if (pendingDevice.size >= MAX_PENDING_DEVICES) {
      const oldest = pendingDevice.keys().next().value;
      if (oldest) pendingDevice.delete(oldest);
    }
    const r = await fetchImpl("https://github.com/login/device/code", {
      method: "POST",
      signal: AbortSignal.timeout(DEVICE_TIMEOUT_MS),
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: clientId, scope: "repo read:org" }),
    });
    const j = await r.json();
    if (!j.device_code) throw new Error(j.error_description || "device flow failed");
    pendingDevice.set(j.device_code, { interval: j.interval || 5, last: 0, expiresAt: Date.now() + (j.expires_in || 900) * 1000 });
    return { device_code: j.device_code, user_code: j.user_code, verification_uri: j.verification_uri, interval: j.interval || 5, expires_in: j.expires_in };
  }
  async function devicePoll(device_code) {
    prunePendingDevices();
    const p = pendingDevice.get(device_code);
    if (!p) return { status: "unknown" };
    if (Date.now() - p.last < p.interval * 1000) return { status: "pending" };
    p.last = Date.now();
    const r = await fetchImpl("https://github.com/login/oauth/access_token", {
      method: "POST",
      signal: AbortSignal.timeout(DEVICE_TIMEOUT_MS),
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: clientId, device_code, grant_type: "urn:ietf:params:oauth:grant-type:device_code" }),
    });
    const j = await r.json();
    if (j.access_token) { pendingDevice.delete(device_code); return { status: "ok", token: j.access_token }; }
    if (j.error === "slow_down") { p.interval += 5; return { status: "pending" }; }
    if (j.error === "authorization_pending") return { status: "pending" };
    pendingDevice.delete(device_code);
    return { status: "error", error: j.error_description || j.error };
  }

  // ---------- per-token day cache ----------
  const caches = new Map();
  function cacheFor(cacheKey, login = cacheKey) {
    if (caches.has(cacheKey)) return caches.get(cacheKey);
    const safeLogin = safePart(login);
    const file = path.join(cacheDir, `days-${safeLogin}-${safePart(cacheKey)}.json`);
    const legacyFile = path.join(cacheDir, `days-${safeLogin}.json`);
    let raw = {}, migrated = false;
    try { raw = JSON.parse(fs.readFileSync(file, "utf8")); }
    catch {
      // Preserve an existing owner day cache once when upgrading to token-scoped filenames.
      if (ownerHash && cacheKey === ownerHash && fs.existsSync(legacyFile)) {
        try { raw = JSON.parse(fs.readFileSync(legacyFile, "utf8")); migrated = true; } catch {}
      }
    }
    const stored = raw.days && raw.fetchedAt ? raw : { days: raw, fetchedAt: {} };
    stored.emptyAt ||= {};
    const keepAfter = () => Date.now() - 7 * 24 * 60 * 60 * 1000;
    const pruned = pruneCache(stored, shift(today(), -MAX_RANGE_DAYS), keepAfter());
    let timer = null, writing = false, dirty = false, pendingFlush = null;
    async function flush() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (writing) { dirty = true; return pendingFlush; }
      writing = true;
      pendingFlush = (async () => {
        try {
          do {
            dirty = false;
            pruneCache(stored, shift(today(), -MAX_RANGE_DAYS), keepAfter());
            await writeAtomic(file, JSON.stringify(stored), 0o600);
          } while (dirty);
        } catch (e) { log(`could not save day cache for ${login}: ${e.message}`); }
        finally { writing = false; pendingFlush = null; }
      })();
      return pendingFlush;
    }
    const entry = {
      data: stored.days, fetchedAt: stored.fetchedAt, emptyAt: stored.emptyAt,
      save() { clearTimeout(timer); timer = setTimeout(flush, flushDebounceMs); },
      flush,
      hasPending() { return Boolean(timer || writing || dirty); },
    };
    if (pruned || migrated) entry.save();
    caches.set(cacheKey, entry);
    return entry;
  }
  async function flushAll() {
    await Promise.all([...caches.values()].filter((c) => c.hasPending()).map((c) => c.flush()));
  }
  const { dailyData, cachedDaily } = createActivity({ cacheFor, laneFor, log });

  // ---------- live (GraphQL) ----------
  const liveSearches = new WeakMap();
  const largeReposByClient = new WeakMap();
  async function searchAll(c, q, fragment) {
    const query = `query($q:String!,$first:Int!,$after:String){ search(query:$q,type:ISSUE,first:$first,after:$after){ issueCount pageInfo{hasNextPage endCursor} nodes{ ${fragment} } } }`;
    const sorted = `${q} sort:created-desc`;
    if (!liveSearches.has(c)) liveSearches.set(c, createLiveSearch());
    return liveSearches.get(c)(sorted, async (after, first) => (await c.graphql(query, { q: sorted, first, after })).search,
      { q: sorted, log: (msg) => log(`[${c.login || "?"}] live search "${sorted}": ${msg}`) });
  }
  const ISSUE_FRAG = `... on Issue { number title url createdAt updatedAt bodyText comments{ totalCount } repository{ nameWithOwner } labels(first:10){ nodes{ name color } } milestone{ title }
    linkedPrs: closedByPullRequestsReferences(first:10, includeClosedPrs:false){ nodes{ number title url isDraft state repository{ nameWithOwner } } } }`;
  const PR_FRAG = `... on PullRequest { number title url createdAt updatedAt isDraft reviewDecision mergeable headRefName baseRefName additions deletions repository{ nameWithOwner }
    labels(first:10){ nodes{ name color } } statusCheckRollup{ state } closingIssuesReferences(first:5){ nodes{ number title url } }
    reviewRequests(first:5){ nodes{ requestedReviewer{ ... on User{ login } ... on Team{ name } } } } }`;
  function firstLine(text) {
    const line = (text || "").split("\n").map((l) => l.trim()).find((l) => l.length > 20 && !/^#|^\*\*|^[-*] |^\[/.test(l)) || "";
    return line.length > 180 ? line.slice(0, 177).replace(/\s+\S*$/, "") + "…" : line;
  }
  function slimPr(n) {
    return { repo: n.repository.nameWithOwner, number: n.number, title: n.title, url: n.url, created_at: n.createdAt, updated_at: n.updatedAt, draft: n.isDraft, reviewDecision: n.reviewDecision, mergeable: n.mergeable, checks: n.statusCheckRollup?.state || null, head: n.headRefName, base: n.baseRefName, additions: n.additions, deletions: n.deletions, labels: n.labels.nodes, closes: n.closingIssuesReferences.nodes, reviewers: n.reviewRequests.nodes.map((r) => r.requestedReviewer?.login || r.requestedReviewer?.name).filter(Boolean) };
  }
  const savedLive = new Map();
  const liveFile = (token) => path.join(cacheDir, `live-${tokenHash(token)}.json`);
  function lastLive(token) {
    if (!savedLive.has(token)) {
      let v = null;
      try { v = JSON.parse(fs.readFileSync(liveFile(token), "utf8")); } catch {}
      for (const i of v?.issues || []) i.branches ||= [];
      savedLive.set(token, v);
    }
    return savedLive.get(token);
  }

  async function assignedIssues(c, user) {
    const issues = (await searchAll(c, `assignee:${user} is:issue is:open`, ISSUE_FRAG)).map((n) => ({ repo: n.repository.nameWithOwner, number: n.number, title: n.title, url: n.url, created_at: n.createdAt, updated_at: n.updatedAt, labels: n.labels.nodes, comments: n.comments.totalCount, why: firstLine(n.bodyText), milestone: n.milestone?.title || null, linkedPrs: n.linkedPrs.nodes.map((p) => ({ repo: p.repository.nameWithOwner, number: p.number, title: p.title, url: p.url, draft: p.isDraft, state: p.state })), branches: [] }));
    if (!largeReposByClient.has(c)) largeReposByClient.set(c, new Map());
    const started = await startedWork(issues.filter((i) => !i.linkedPrs.length), (query) => c.graphql(query), { log: (msg) => log(`[${c.login || "?"}] ${msg}`), largeRepos: largeReposByClient.get(c) });
    for (const i of issues) { const work = started.get(`${i.repo}#${i.number}`); if (work) { i.linkedPrs = work.prs; i.branches = work.branches; } }
    return issues;
  }

  const liveInflight = new Map();
  async function liveData(c, token) {
    if (liveInflight.has(token)) return liveInflight.get(token);
    const run = (async () => {
      const user = await c.me();
      const prev = lastLive(token);
      const verifying = [];
      const keepIfDoubted = (promise, name, fallback) => promise.catch((e) => {
        if (e.doubtedEmpty && Array.isArray(fallback)) {
          verifying.push(name);
          log(`[${user}] holding previous ${name} while confirming empty result`);
          return fallback;
        }
        throw e;
      });
      const [issues, prs, reviewRequests] = await Promise.all([
        keepIfDoubted(assignedIssues(c, user), "issues", prev?.issues),
        keepIfDoubted(searchAll(c, `author:${user} is:pr is:open`, PR_FRAG).then((r) => r.map(slimPr)), "prs", prev?.prs),
        keepIfDoubted(searchAll(c, `review-requested:${user} is:pr is:open`, PR_FRAG).then((r) => r.map(slimPr)), "reviewRequests", prev?.reviewRequests),
      ]);
      const data = { user, fetchedAt: new Date().toISOString(), issues, prs, reviewRequests, ...(verifying.length ? { verifying } : {}) };
      savedLive.set(token, data);
      writeAtomic(liveFile(token), JSON.stringify(data), 0o600).catch((e) => log(`could not save live lists: ${e.message}`));
      return data;
    })().finally(() => liveInflight.delete(token));
    liveInflight.set(token, run);
    return run;
  }

  // ---------- local repos (owner only, repos.mjs) ----------
  const localRepos = createRepoScanner({ roots: repoRoots, skip: repoSkip, file: path.join(cacheDir, "local-repos.json"), log });
  if (ownerToken && !demo && enableWarm) localRepos.list().catch((e) => log(`local repo scan failed: ${e.message}`));

  // ---------- background warm for every known token ----------
  let warming = false;
  async function warm() {
    if (warming) return; warming = true;
    try {
      const tokens = new Set([ownerToken, ...Object.values(sessions).map((s) => s.token)].filter(Boolean));
      for (const token of tokens) {
        const c = client(token);
        const t = today();
        for (const [from, force, what] of [[shift(t, -1), true, "refresh"], [shift(t, -(WARM_DAYS - 1)), false, `${WARM_DAYS}-day warm`]]) {
          try { await dailyData(c, from, t, force, true); }
          catch (e) { console.error(`${what} failed for ${c.login || "?"}:`, e.message); }
        }
      }
    } finally { warming = false; }
  }
  const warmTimers = [];
  if (enableWarm) {
    warmTimers.push(setTimeout(warm, 500));
    warmTimers.push(setInterval(warm, 5 * 60 * 1000));
  }

  // ---------- http ----------
  async function send(req, res, code, body, type = "application/json", headers = {}) {
    const raw = type.startsWith("application/json") ? Buffer.from(JSON.stringify(body)) : Buffer.isBuffer(body) ? body : Buffer.from(body);
    const outHeaders = { "Content-Type": type, "Cache-Control": "no-store", ...headers };
    const acceptsGzip = /\bgzip\b/i.test(req.headers["accept-encoding"] || "");
    if (acceptsGzip && raw.length >= GZIP_MIN_BYTES) {
      const zipped = await gzip(raw);
      outHeaders["Content-Encoding"] = "gzip";
      outHeaders.Vary = "Accept-Encoding";
      res.writeHead(code, outHeaders);
      res.end(zipped);
      return;
    }
    res.writeHead(code, outHeaders);
    res.end(raw);
  }

  function readBody(req, maxBytes = MAX_BODY_BYTES) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let bytes = 0, done = false;
      const finish = (fn, val) => { if (done) return; done = true; fn(val); };
      req.on("data", (d) => {
        if (done) return;
        bytes += d.length;
        if (bytes > maxBytes) {
          finish(reject, Object.assign(new Error("request body too large"), { code: 413 }));
          req.resume();
          return;
        }
        chunks.push(d);
      });
      req.on("end", () => finish(resolve, Buffer.concat(chunks).toString("utf8")));
      req.on("error", (e) => finish(reject, e));
      req.on("aborted", () => finish(reject, Object.assign(new Error("request aborted"), { code: 400 })));
    });
  }

  async function readJson(req) {
    const raw = await readBody(req);
    if (!raw) return {};
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch { throw Object.assign(new Error("invalid json"), { code: 400 }); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw Object.assign(new Error("invalid json"), { code: 400 });
    return parsed;
  }

  function checkPostCsrf(req) {
    const fetchSite = (req.headers["sec-fetch-site"] || "").toLowerCase();
    if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") return { code: 403, error: "cross-site request rejected" };
    if (req.headers.origin) {
      let originHost = "";
      try { originHost = new URL(req.headers.origin).host.toLowerCase(); } catch { return { code: 403, error: "invalid origin" }; }
      if (originHost !== (req.headers.host || "").toLowerCase()) return { code: 403, error: "cross-origin request rejected" };
    }
    const ct = (req.headers["content-type"] || "").toLowerCase();
    if (!ct.startsWith("application/json")) return { code: 415, error: "Content-Type must be application/json" };
    return null;
  }

  const server = http.createServer(async (req, res) => {
    let url = null;
    let activeToken = null;
    try {
      const reqHost = hostOf(req.headers.host);
      if (strictHost && !allowedHostSet.has(reqHost)) {
        return await send(req, res, 403, { error: "forbidden host" });
      }
      try { url = new URL(req.url, `http://${reqHost ? req.headers.host.trim() : "localhost"}`); }
      catch { return await send(req, res, 400, { error: "bad request url" }); }
      if (req.method === "POST") {
        const csrfErr = checkPostCsrf(req);
        if (csrfErr) return await send(req, res, csrfErr.code, { error: csrfErr.error });
      }
      if (demo && url.pathname.startsWith("/api/")) {
        if (url.pathname === "/api/auth/status" || url.pathname === "/api/me") return send(req, res, 200, { loggedIn: true, login: "octocat", owner: true, deviceFlow: false });
        if (url.pathname === "/api/live") return send(req, res, 200, demoLive(today()));
        if (url.pathname === "/api/repos") return send(req, res, 200, { repos: demoRepos });
        if (url.pathname === "/api/daily") {
          const to = url.searchParams.get("to") || today(), from = url.searchParams.get("from") || to;
          const range = parseDayRange(from, to);
          if (range.error) return send(req, res, 400, { error: range.error });
          const days = daysBetween(from, to);
          if (url.searchParams.get("cached") === "1") return send(req, res, 200, { user: "octocat", from, to, today: today(), days: [], metrics: { issuesOpened: {}, issuesClosed: {}, prsOpened: {}, prsMerged: {} }, settled: [] });
          return send(req, res, 200, { user: "octocat", from, to, today: today(), days, metrics: demoDaily(days, today()) });
        }
        return send(req, res, 404, { error: "not found" });
      }
      if (url.pathname === "/api/auth/status") {
        const s = sessionFor(req);
        if (!s) return send(req, res, 200, { loggedIn: false, deviceFlow: Boolean(clientId) });
        activeToken = s.token;
        try { const login = await client(s.token).me(); return send(req, res, 200, { loggedIn: true, login, owner: Boolean(s.owner), deviceFlow: Boolean(clientId) }); }
        catch (e) {
          if (e.code === 401) {
            drop(s.token);
            if (s.sid) { delete sessions[s.sid]; saveSessions(); }
            return send(req, res, 200, { loggedIn: false, deviceFlow: Boolean(clientId), error: "Saved token was rejected, sign in again" });
          }
          throw e;
        }
      }
      if (url.pathname === "/api/auth/device/start" && req.method === "POST") {
        if (!clientId) return send(req, res, 400, { error: "GITHUB_CLIENT_ID is not set on the server" });
        return send(req, res, 200, await deviceStart());
      }
      if (url.pathname === "/api/auth/device/poll" && req.method === "POST") {
        const { device_code } = await readJson(req);
        const r = await devicePoll(device_code);
        if (r.status === "ok") {
          let login = null;
          try { login = await client(r.token).me(); } catch (e) { if (e.code !== 429) { drop(r.token); throw e; } log(`device sign-in: ${e.message}; saving the session without a login`); }
          newSession(res, r.token, login); if (enableWarm) setTimeout(warm, 100); return send(req, res, 200, { status: "ok", login });
        }
        return send(req, res, 200, r);
      }
      if (url.pathname === "/api/auth/token" && req.method === "POST") {
        const { token } = await readJson(req);
        if (typeof token !== "string" || !/^[\w-]+$/.test(token)) return send(req, res, 400, { error: "Paste a GitHub token" });
        try { const login = await client(token).me(); newSession(res, token, login); if (enableWarm) setTimeout(warm, 100); return send(req, res, 200, { status: "ok", login }); }
        catch (e) { if (e.code === 401) { drop(token); return send(req, res, 401, { error: "GitHub rejected that token" }); } drop(token); throw e; }
      }
      if (url.pathname === "/api/auth/logout" && req.method === "POST") {
        const sid = cookie(req, "ghdash");
        if (sid && sessions[sid]) {
          const tok = sessions[sid].token;
          delete sessions[sid]; saveSessions();
          if (tok && tok !== ownerToken) {
            drop(tok);
            savedLive.delete(tok);
            fs.promises.unlink(liveFile(tok)).catch(() => {});
          }
        }
        res.setHeader("Set-Cookie", "ghdash=; Path=/; Max-Age=0");
        return send(req, res, 200, { ok: true });
      }

      if (url.pathname.startsWith("/api/")) {
        const s = sessionFor(req);
        if (!s) return send(req, res, 401, { error: "Sign in with GitHub first" });
        activeToken = s.token;
        const c = client(s.token);
        if (url.pathname === "/api/live" && url.searchParams.get("saved") === "1") return send(req, res, 200, lastLive(s.token) || { none: true });
        if (url.pathname === "/api/live") return send(req, res, 200, await liveData(c, s.token));
        if (url.pathname === "/api/me") return send(req, res, 200, { login: await c.me(), owner: Boolean(s.owner) });
        if (url.pathname === "/api/repos") return send(req, res, 200, { repos: s.owner ? await localRepos.list() : [] });
        if (url.pathname === "/api/daily") {
          const to = url.searchParams.get("to") || today(), from = url.searchParams.get("from") || to;
          const range = parseDayRange(from, to);
          if (range.error) return send(req, res, 400, { error: range.error });
          const user = await c.me();
          if (url.searchParams.get("cached") === "1") return send(req, res, 200, wireDaily(cachedDaily(c.cacheKey, from, to, user)));
          return send(req, res, 200, wireDaily(await laneFor(user).whileUser(() => dailyData(c, from, to, url.searchParams.get("force") === "1"))));
        }
        return send(req, res, 404, { error: "not found" });
      }

      let file = url.pathname === "/" ? "/index.html" : url.pathname;
      file = path.join(publicDir, path.normalize(file));
      if (!file.startsWith(publicDir + path.sep)) return send(req, res, 404, "not found", "text/plain");
      let stat;
      try { stat = await fs.promises.stat(file); } catch { return send(req, res, 404, "not found", "text/plain"); }
      if (!stat.isFile()) return send(req, res, 404, "not found", "text/plain");
      const etag = `W/"${stat.size}-${Math.trunc(stat.mtimeMs)}"`;
      if (req.headers["if-none-match"] === etag) { res.writeHead(304, { "Cache-Control": "no-cache", ETag: etag }); return res.end(); }
      return send(req, res, 200, await fs.promises.readFile(file), MIME[path.extname(file)] || "application/octet-stream", { "Cache-Control": "no-cache", ETag: etag });
    } catch (e) {
      if (e.code === 429) {
        log(`${url?.pathname || req.url}: ${e.message}`);
        return await send(req, res, 429, { error: e.message, until: e.until }, "application/json", { "Retry-After": String(Math.max(Math.ceil((e.until - Date.now()) / 1000), 1)) });
      }
      if (e.code === 400 || e.code === 413) return await send(req, res, e.code, { error: e.message }, "application/json", e.code === 413 ? { Connection: "close" } : {});
      console.error(e);
      if (e.code === 401) { if (activeToken) drop(activeToken); return await send(req, res, 401, { error: "Sign in with GitHub first" }); }
      return await send(req, res, 500, { error: String(e.message || e) });
    }
  });

  async function shutdown() {
    for (const t of warmTimers) { clearTimeout(t); clearInterval(t); }
    const closing = new Promise((r) => server.close(r));
    server.closeIdleConnections?.();
    await closing;
    await flushAll();
  }

  return { server, flushAll, shutdown };
}

if (path.resolve(process.argv[1] || "") === fileURLToPath(import.meta.url)) {
  const PORT = Number(process.env.PORT || 4747);
  const HOST = process.env.HOST || "127.0.0.1";
  const CLIENT_ID = process.env.GITHUB_CLIENT_ID || "";
  let ownerToken = "";
  try { ownerToken = execFileSync("gh", ["auth", "token"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch {}
  const { server, shutdown } = createDashboardServer({ host: HOST, clientId: CLIENT_ID, ownerToken });
  let exiting = false;
  const onSignal = () => {
    if (exiting) return; exiting = true;
    shutdown().finally(() => process.exit(0));
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  server.listen(PORT, HOST, () => console.log(`github-dashboard → http://${HOST}:${PORT}${CLIENT_ID ? " (device-flow sign-in enabled)" : " (sign-in by pasted token only; set GITHUB_CLIENT_ID for one-click GitHub sign-in)"}`));
}
