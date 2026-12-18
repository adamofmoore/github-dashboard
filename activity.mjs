// Activity by day: the four search metrics, fetched per local day and cached. server.mjs
// passes in the per-login cache and search lane, so the whole path from a search reply to
// a cache write can be tested without starting a server.
import { firstPage, restPages } from "./search.mjs";
import Dates from "./public/dates.js";

export const API = "https://api.github.com";

// ---------- day math (local timezone, midnight to midnight) ----------
const pad = (n) => String(n).padStart(2, "0");
export const { dayKey, daysBetween, shift, today } = Dates;
export const localDay = (iso) => dayKey(new Date(iso));
export function startOfDay(key) { const [y, m, d] = key.split("-").map(Number); return new Date(y, m - 1, d, 0, 0, 0, 0); }
export function endOfDay(key) { const [y, m, d] = key.split("-").map(Number); return new Date(y, m - 1, d, 23, 59, 59, 999); }
function offsetIso(d) {
  const off = -d.getTimezoneOffset(), sign = off >= 0 ? "+" : "-", a = Math.abs(off);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

// ---------- metrics ----------
export const METRICS = {
  issuesOpened: { q: (u) => `author:${u} is:issue`, field: "created", ts: (i) => i.created_at },
  issuesClosed: { q: (u) => `assignee:${u} is:issue`, field: "closed", ts: (i) => i.closed_at },
  prsOpened: { q: (u) => `author:${u} is:pr`, field: "created", ts: (i) => i.created_at },
  prsMerged: { q: (u) => `author:${u} is:pr`, field: "merged", ts: (i) => i.pull_request?.merged_at },
};
export function slim(i) {
  return { repo: i.repository_url.replace(`${API}/repos/`, ""), number: i.number, title: i.title, url: i.html_url, state: i.state, state_reason: i.state_reason || null, draft: i.draft || false, created_at: i.created_at, closed_at: i.closed_at, merged_at: i.pull_request?.merged_at || null, is_pr: Boolean(i.pull_request) };
}
// Whether an issue, as the issues API returns it, still belongs in this metric's range.
export function belongsIn(metric, user, issue, isPr, fromKey, toKey) {
  const ts = METRICS[metric].ts(issue), who = metric === "issuesClosed" ? (issue.assignees || []).map((a) => a.login) : [issue.user?.login];
  return Boolean(ts) && Boolean(issue.pull_request) === isPr && who.includes(user) && localDay(ts) >= fromKey && localDay(ts) <= toKey;
}

export const FRESH_MS = 90 * 1000; // how long today's counts are reused
export const CONFIRM_MS = 10 * 60 * 1000; // how far apart two unverifiable empty answers must be to settle a day
export const CHECK_ITEMS = 5; // cached items read directly to test an empty answer
const METRIC_KEYS = Object.keys(METRICS);
const COUNT_ONLY_METRICS = new Set(["issuesOpened", "prsOpened"]);

// Removes dead metrics (no longer in METRICS) and days older than cutoffDay from a stored
// cache. Days older than cutoffDay that were touched at or after keepAfterMs (e.g. a
// freshly viewed historical custom range) are kept so they settle and stay cached.
export function pruneCache(stored, cutoffDay, keepAfterMs = 0) {
  let pruned = false;
  const bags = [stored.days, stored.fetchedAt, stored.emptyAt].filter(Boolean);
  const keys = new Set();
  for (const bag of bags) for (const k of Object.keys(bag)) keys.add(k);
  for (const k of keys) {
    const sep = k.indexOf(":");
    const metric = sep >= 0 ? k.slice(0, sep) : "";
    const day = sep >= 0 ? k.slice(sep + 1) : "";
    const dead = !Object.hasOwn(METRICS, metric);
    const touched = Math.max(stored.fetchedAt?.[k] || 0, stored.emptyAt?.[k] || 0);
    if (dead || (day < cutoffDay && (!keepAfterMs || touched < keepAfterMs))) {
      for (const bag of bags) if (k in bag) { delete bag[k]; pruned = true; }
    }
  }
  return pruned;
}

// Shrinks a dailyData/cachedDaily payload for HTTP without changing the server cache
// (stillInRange needs full slim items on disk). Opened metrics are only counted by repo
// in the UI; closed/merged lists keep only the fields they render.
export function wireDaily(result) {
  const metrics = {};
  for (const [metric, byDay] of Object.entries(result.metrics)) {
    const out = {};
    if (COUNT_ONLY_METRICS.has(metric)) {
      for (const [day, list] of Object.entries(byDay)) {
        const counts = {};
        for (const it of list) counts[it.repo] = (counts[it.repo] || 0) + 1;
        out[day] = counts;
      }
    } else if (metric === "prsMerged") {
      for (const [day, list] of Object.entries(byDay)) {
        out[day] = list.map((p) => ({ repo: p.repo, number: p.number, title: p.title, url: p.url, merged_at: p.merged_at }));
      }
    } else if (metric === "issuesClosed") {
      for (const [day, list] of Object.entries(byDay)) {
        out[day] = list.map((i) => ({ repo: i.repo, number: i.number, title: i.title, url: i.url, state: i.state, state_reason: i.state_reason, created_at: i.created_at, closed_at: i.closed_at }));
      }
    } else {
      Object.assign(out, byDay);
    }
    metrics[metric] = out;
  }
  return { ...result, metrics };
}

export function createActivity({ cacheFor, laneFor, log = () => {} }) {
  function isSettled(cache, day, tKey) {
    if (day >= tKey) return false;
    const end = endOfDay(day).getTime();
    return METRIC_KEYS.every((m) => {
      const k = `${m}:${day}`;
      return (cache.fetchedAt[k] || 0) >= end && cache.data[k] !== undefined;
    });
  }
  // Whether items we already had still belong in the range, read from the issues
  // themselves rather than through search: true if one does, false only when every known
  // item was read and none does, null when that cannot be told (too many to read them
  // all, or some unreadable), which firstPage treats like knowing nothing.
  async function stillInRange(c, metric, user, known, fromKey, toKey) {
    let unread = Math.max(known.length - CHECK_ITEMS, 0);
    for (const item of known.slice(0, CHECK_ITEMS)) {
      let issue;
      try { issue = await c.gh(`${API}/repos/${item.repo}/issues/${item.number}`); }
      catch (e) {
        if (e.status === 404 || e.status === 410) continue; // gone for this token, so gone from its search too
        if (e.status === 403 || e.status === 451) { unread++; continue; } // SSO or legal block: no evidence either way
        if (e.code === 429) return null; // rate-limited reads say nothing, and the rest would be too; search can still ask again
        throw e;
      }
      if (belongsIn(metric, user, issue, item.is_pr, fromKey, toKey)) return true;
    }
    return unread ? null : false;
  }

  // `known` is what the cache already holds for the range, each item tagged with its day.
  // Each returned day carries `unconfirmed` when its emptiness rests on answers nothing
  // could check.
  async function searchRange(c, metric, fromKey, toKey, user, prio, known = []) {
    const m = METRICS[metric];
    const q = `${m.q(user)} ${m.field}:${offsetIso(startOfDay(fromKey))}..${offsetIso(endOfDay(toKey))}`;
    const page = (p) => c.gh(`${API}/search/issues?q=${encodeURIComponent(q)}&per_page=100&page=${p}`, {}, prio);
    const label = `${metric} ${fromKey}..${toKey}`;
    const first = await firstPage(page, known.length ? () => stillInRange(c, metric, user, known, fromKey, toKey) : null, label, fromKey !== toKey);
    if (first.total_count > 1000 && fromKey !== toKey) {
      const days = daysBetween(fromKey, toKey), mid = days[Math.floor(days.length / 2) - 1], next = days[Math.floor(days.length / 2)];
      const [a, b] = await Promise.all([searchRange(c, metric, fromKey, mid, user, prio, known.filter((i) => i.day <= mid)), searchRange(c, metric, next, toKey, user, prio, known.filter((i) => i.day >= next))]);
      return a.concat(b);
    }
    const items = await restPages(page, first, label);
    const buckets = {};
    for (const k of daysBetween(fromKey, toKey)) buckets[k] = [];
    for (const it of items) { const ts = m.ts(it); if (!ts) continue; const k = localDay(ts); if (buckets[k]) buckets[k].push(slim(it)); }
    return Object.entries(buckets).map(([day, list]) => ({ day, items: list, unconfirmed: Boolean(first.unconfirmed) }));
  }

  // Writes a fetched range to the cache and returns what each day now shows.
  // `startedAt` is when the search began, so a request sent before midnight cannot
  // falsely settle that day if its response lands after midnight, and an older
  // overlapping span cannot overwrite a newer fetch's counts.
  function settle(cache, metric, result, startedAt = Date.now()) {
    const days = {}, pending = [];
    for (const { day, items, unconfirmed } of result) {
      const k = `${metric}:${day}`;
      if ((cache.fetchedAt[k] || 0) > startedAt && cache.data[k] !== undefined) {
        days[day] = cache.data[k];
        continue;
      }
      if (unconfirmed) {
        // Nothing could check this empty answer, and false ones come in bursts, so the
        // day settles only once another answer at least CONFIRM_MS later agrees. An
        // earlier settled empty counts as that answer, but for a past day only one seen
        // after the day ended. Until then it keeps what it had, minus its fresh stamp, so
        // later loads come back to confirm it.
        const after = (at) => (at !== undefined && (day >= today() || at >= endOfDay(day).getTime()) ? at : undefined);
        const prior = after(cache.emptyAt[k] ?? (cache.fetchedAt[k] && cache.data[k]?.length === 0 ? cache.fetchedAt[k] : undefined));
        if (prior === undefined || startedAt - prior < CONFIRM_MS) {
          cache.emptyAt[k] = prior ?? startedAt; delete cache.fetchedAt[k]; days[day] = cache.data[k] || [];
          if (days[day].length) pending.push(k); // showing saved items that may be gone
          continue;
        }
      }
      delete cache.emptyAt[k];
      cache.data[k] = items; cache.fetchedAt[k] = startedAt; days[day] = items;
    }
    return { days, stale: [], pending };
  }
  // When search keeps answering wrong for a range, that range keeps its saved days but
  // loses their fresh stamps, so the next load asks again; the rest still refresh.
  function kept(cache, metric, a, b, e) {
    if (e.code !== "UNRELIABLE") throw e;
    log(`${e.message}; keeping saved data`);
    // A known item proved the range isn't empty, so any empty answer awaiting
    // confirmation was wrong: the next one starts a fresh CONFIRM_MS window.
    for (const d of daysBetween(a, b)) { delete cache.fetchedAt[`${metric}:${d}`]; delete cache.emptyAt[`${metric}:${d}`]; }
    return { days: {}, stale: [`${metric} ${a}..${b}`], pending: [] };
  }

  const inflight = new Map();
  async function dailyData(c, fromKey, toKey, force, background = false) {
    const user = await c.me();
    const cacheKey = c.cacheKey || user;
    const cache = cacheFor(cacheKey, user), lane = laneFor(user);
    const tKey = today(), days = daysBetween(fromKey, toKey), out = {}, stale = [], pending = [];
    for (const metric of Object.keys(METRICS)) {
      out[metric] = {};
      // A past day is reusable only once it was fetched after it ended — otherwise a
      // day cached mid-evening would keep its partial counts forever.
      const fresh = (d) => { const at = cache.fetchedAt[`${metric}:${d}`] || 0; return at > 0 && (d < tKey ? at >= endOfDay(d).getTime() : Date.now() - at < FRESH_MS); };
      const missing = days.filter((d) => force || !(fresh(d) && cache.data[`${metric}:${d}`]));
      const spans = [];
      for (const d of missing) { const last = spans[spans.length - 1]; if (last && daysBetween(last[1], d).length === 2) last[1] = d; else spans.push([d, d]); }
      await Promise.all(spans.map(async ([a, b]) => {
        const key = `${cacheKey}:${metric}:${a}:${b}`;
        if (!inflight.has(key)) {
          const prio = { background }, known = daysBetween(a, b).flatMap((d) => (cache.data[`${metric}:${d}`] || []).map((i) => ({ ...i, day: d })));
          const startedAt = Date.now();
          // The job writes its result to the cache itself, once, and saves it, so the write
          // lands even if a later metric fails the request; every caller sharing it only
          // reads the outcome, so none can re-apply it over another's write.
          const done = searchRange(c, metric, a, b, user, prio, known).then((result) => settle(cache, metric, result, startedAt), (e) => kept(cache, metric, a, b, e)).finally(() => cache.save());
          inflight.set(key, { prio, done: done.finally(() => inflight.delete(key)) });
        }
        // Background searches yield to page requests, so a page request awaiting a fetch the
        // warm loop started has to take it over, or each would wait on the other forever.
        const job = inflight.get(key);
        if (!background) lane.promote(job.prio);
        const r = await job.done;
        Object.assign(out[metric], r.days); stale.push(...r.stale); pending.push(...r.pending);
      }));
      for (const d of days) if (!out[metric][d]) out[metric][d] = cache.data[`${metric}:${d}`] || [];
    }
    const settled = days.filter((d) => isSettled(cache, d, tKey));
    return { user, from: fromKey, to: toKey, today: tKey, days, metrics: out, stale, pending, settled };
  }

  // Returns only the days already cached across all metrics, with zero GitHub calls.
  // Uncached days are omitted so the client keeps showing skeletons for them.
  function cachedDaily(cacheKey, fromKey, toKey, user = cacheKey) {
    const cache = cacheFor(cacheKey, user), tKey = today();
    const days = daysBetween(fromKey, toKey).filter((d) => METRIC_KEYS.every((m) => cache.data[`${m}:${d}`] !== undefined));
    const out = {};
    for (const metric of METRIC_KEYS) {
      out[metric] = {};
      for (const d of days) out[metric][d] = cache.data[`${metric}:${d}`];
    }
    const settled = days.filter((d) => isSettled(cache, d, tKey));
    return { user, from: fromKey, to: toKey, today: tKey, days, metrics: out, stale: [], pending: [], settled };
  }

  return { dailyData, cachedDaily };
}
