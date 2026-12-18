// Work started on an issue that GitHub's linked-PR list cannot show: a pushed branch
// named for the issue. People and coding agents push `perf/1886-clip-plane` well before
// they open a pull request, and a pull request opened without "Fixes #1886" never links
// at all, so those issues read as not started while they are being worked on (eleven
// assigned issues, one pushed branch, none in flight on 2026-12-15). No I/O here:
// server.mjs passes in the request, and test/branches.test.js pins the behaviour.
import { isGitHubQueryFailure } from "./live-search.mjs";

export const CHUNK = 25;   // issues asked about per request, as small as a live-search page
export const MATCHES = 20; // branches per issue on the first page; a number rarely matches more
export const MORE = 100;   // per later page (GitHub's most), so #1 in a busy repo takes few requests
export const PREFLIGHT_MIN = 2; // min unlinked issues in a repo before preflighting its branch names
export const LARGE_REPO_TTL_MS = 15 * 60 * 1000; // skip redundant preflight for >MORE-branch repos

// True when the branch name carries the issue number where a person would put it: opening
// a path segment (`1886-clip`, `perf/1886-clip`, GitHub's own "Create a branch" names) or
// right after `issue`/`gh` (`claude/issue-1886`). A number anywhere else is usually a
// version, a hash or a date (`v134`, `0.1.6`, `2026-12-15`), so it does not count.
// GitHub's Revert button names its branch `revert-607-fix/494-place-cue`: that undoes
// pull request #607, it is not work on #494.
export function namesIssue(branch, number) {
  const n = String(number);
  if (/^revert-\d+-/i.test(branch)) return false;
  return new RegExp(`(?:(?:^|/)#?|(?:^|[-_/])(?:issues?|gh)[-_/]?#?)${n}(?=$|[-_/])(?!-\\d\\d-\\d\\d(?!\\d))`, "i").test(branch);
}

const REF = `name target{ ... on Commit{ committedDate } }
  open: associatedPullRequests(states:OPEN, first:5){ nodes{ number title url isDraft state repository{ nameWithOwner } } }
  all: associatedPullRequests{ totalCount }`;
// GitHub's `query` matches the number anywhere in a branch name; namesIssue narrows it.
function queryFor(asks) {
  return `query{ ${asks.map((a, k) => { const [owner, name] = a.repo.split("/");
    return `q${k}: repository(owner:${JSON.stringify(owner)}, name:${JSON.stringify(name)}) { refs(refPrefix:"refs/heads/", query:"${a.number}", first:${a.after === null ? MATCHES : MORE}, after:${JSON.stringify(a.after)}) { pageInfo{ hasNextPage endCursor } nodes{ ${REF} } } }`; }).join("\n") } }`;
}
function preflightQueryFor(repos) {
  return `query{ ${repos.map((repo, k) => { const [owner, name] = repo.split("/");
    return `r${k}: repository(owner:${JSON.stringify(owner)}, name:${JSON.stringify(name)}) { refs(refPrefix:"refs/heads/", first:${MORE}) { pageInfo{ hasNextPage } nodes{ name } } }`; }).join("\n") } }`;
}

// For repos with multiple unlinked issues, fetch just branch names once (up to MORE).
// Repos with <= MORE branches are filtered locally with namesIssue so only issues with
// a matching branch need the heavier PR/commit lookup; larger repos fall back cleanly.
async function filterByRepoBranches(issues, graphql, { chunk, log, largeRepos }) {
  const byRepo = new Map();
  for (const i of issues) {
    if (!byRepo.has(i.repo)) byRepo.set(i.repo, []);
    byRepo.get(i.repo).push(i);
  }
  const toPreflight = [], kept = new Set(), now = Date.now();
  for (const [repo, list] of byRepo) {
    if (list.length >= PREFLIGHT_MIN && !(largeRepos && (largeRepos.get(repo) || 0) > now)) toPreflight.push(repo);
    else for (const i of list) kept.add(i);
  }
  let size = chunk;
  while (toPreflight.length) {
    const batch = toPreflight.splice(0, size);
    let data;
    try { data = await graphql(preflightQueryFor(batch)); }
    catch (e) {
      if (!isGitHubQueryFailure(e)) throw e;
      if (batch.length === 1) { for (const i of byRepo.get(batch[0])) kept.add(i); continue; }
      size = Math.floor(batch.length / 2);
      log(`GitHub could not run a branch preflight for ${batch.length} repos; retrying ${size} at a time`);
      toPreflight.unshift(...batch);
      continue;
    }
    batch.forEach((repo, k) => {
      const refs = data[`r${k}`]?.refs;
      if (!refs) throw new Error(`GitHub returned no repository for ${repo} while looking up branches`);
      const list = byRepo.get(repo);
      if (refs.pageInfo?.hasNextPage) {
        if (largeRepos) largeRepos.set(repo, Date.now() + LARGE_REPO_TTL_MS);
        for (const i of list) kept.add(i);
        return;
      }
      if (largeRepos) largeRepos.delete(repo);
      const names = refs.nodes.map((n) => n.name);
      for (const i of list) if (names.some((name) => namesIssue(name, i.number))) kept.add(i);
    });
  }
  return issues.filter((i) => kept.has(i));
}

// issues: [{ repo, number }]. graphql(query) resolves to the response's `data`.
// Resolves to a Map of "repo#number" -> { prs, branches } holding only the issues with
// work started: `prs` are open pull requests from a branch named for the issue (the
// shape of a linked PR), `branches` are such branches with no pull request yet. A branch
// whose pull requests are all merged or closed is finished work and is left out. It
// throws rather than return a partial answer, so an issue never reads as not started
// because its lookup failed.
export async function startedWork(issues, graphql, { chunk = CHUNK, log = () => {}, largeRepos = null } = {}) {
  if (!issues.length) return new Map();
  const candidates = await filterByRepoBranches(issues, graphql, { chunk, log, largeRepos });
  const started = new Map(), asks = candidates.map((i) => ({ repo: i.repo, number: i.number, after: null }));
  let size = chunk;
  while (asks.length) {
    const batch = asks.splice(0, size);
    let data;
    try { data = await graphql(queryFor(batch)); }
    catch (e) {
      // GitHub rejects a request carrying too much work; anything else passes through
      // untouched (server.mjs reads e.code === 401 to sign the user out).
      if (!isGitHubQueryFailure(e) || batch.length === 1) throw e;
      size = Math.floor(batch.length / 2);
      log(`GitHub could not run a branch lookup for ${batch.length} issues; retrying ${size} at a time`);
      asks.unshift(...batch);
      continue;
    }
    batch.forEach((a, k) => {
      const refs = data[`q${k}`]?.refs;
      if (!refs) throw new Error(`GitHub returned no repository for ${a.repo} while looking up branches for #${a.number}`);
      const key = `${a.repo}#${a.number}`;
      for (const ref of refs.nodes) {
        if (!namesIssue(ref.name, a.number)) continue;
        const open = ref.open.nodes.map((p) => ({ repo: p.repository.nameWithOwner, number: p.number, title: p.title, url: p.url, draft: p.isDraft, state: p.state }));
        if (!open.length && ref.all.totalCount) continue;
        if (!started.has(key)) started.set(key, { prs: [], branches: [] });
        const entry = started.get(key);
        if (open.length) {
          for (const p of open) if (!entry.prs.some((x) => x.url === p.url)) entry.prs.push(p);
        } else if (!entry.branches.some((x) => x.name === ref.name)) {
          entry.branches.push({ name: ref.name, url: `https://github.com/${a.repo}/tree/${ref.name.split("/").map(encodeURIComponent).join("/")}`, updated_at: ref.target?.committedDate || null });
        }
      }
      const { hasNextPage, endCursor } = refs.pageInfo;
      if (!hasNextPage) return;
      if (!endCursor || endCursor === a.after) throw new Error(`GitHub's branch list for ${a.repo} did not advance past cursor ${a.after} while looking up #${a.number}`);
      asks.push({ ...a, after: endCursor });
    });
  }
  return started;
}
