const test = require("node:test");
const assert = require("node:assert/strict");
const { namesIssue, startedWork, CHUNK, MATCHES, MORE } = require("../branches.mjs");
const { graphqlError } = require("../live-search.mjs");

const REPO = "trainerroad/coconut-coast-unreal";
const branch = (name, { open = [], prs = open.length, date = "2026-12-15T15:21:01Z" } = {}) => ({
  name, target: { committedDate: date },
  open: { nodes: open.map((number) => ({ number, title: `PR ${number}`, url: `https://github.com/${REPO}/pull/${number}`, isDraft: number % 2 === 0, state: "OPEN", repository: { nameWithOwner: REPO } })) },
  all: { totalCount: prs },
});

// A fake GitHub: `repos` maps "owner/name" to its branches. Like the real `refs(query:)`
// it matches the number anywhere in the name, and pages with offset cursors.
function github(repos, answer = () => {}) {
  const calls = [], preflights = [];
  const graphql = async (query) => {
    const pre = [...query.matchAll(/(r\d+): repository\(owner:"([^"]+)", name:"([^"]+)"\) \{ refs\(refPrefix:"refs\/heads\/", first:(\d+)\)/g)]
      .map((m) => ({ alias: m[1], repo: `${m[2]}/${m[3]}`, first: Number(m[4]) }));
    if (pre.length) {
      preflights.push(pre);
      const override = answer(pre, preflights.length + calls.length, "preflight");
      if (override instanceof Error) throw override;
      return Object.fromEntries(pre.map((p) => {
        const all = repos[p.repo] || [];
        return [p.alias, { refs: { pageInfo: { hasNextPage: all.length > p.first }, nodes: all.slice(0, p.first).map((b) => ({ name: b.name })) } }];
      }));
    }
    const asks = [...query.matchAll(/(q\d+): repository\(owner:"([^"]+)", name:"([^"]+)"\) \{ refs\(refPrefix:"refs\/heads\/", query:"(\d+)", first:(\d+), after:(null|"\d+")\)/g)]
      .map((m) => ({ alias: m[1], repo: `${m[2]}/${m[3]}`, number: Number(m[4]), first: Number(m[5]), offset: m[6] === "null" ? 0 : Number(JSON.parse(m[6])) }));
    calls.push(asks);
    const override = answer(asks, preflights.length + calls.length, "issue");
    if (override instanceof Error) throw override;
    return Object.fromEntries(asks.map((a) => {
      const hits = (repos[a.repo] || []).filter((b) => b.name.includes(String(a.number))), end = a.offset + a.first;
      return [a.alias, { refs: { pageInfo: { hasNextPage: end < hits.length, endCursor: String(end) }, nodes: hits.slice(a.offset, end) } }];
    }));
  };
  return { graphql, calls, preflights };
}
const issue = (number, repo = REPO) => ({ repo, number });

test("a branch names an issue when the number opens a path segment or follows issue/gh", () => {
  for (const name of ["perf/1886-clip-plane-and-post-chain", "1886-clip-plane", "fix/1886", "adam/1886_clip", "#1886-clip", "claude/issue-1886-20261215", "fix/issue_1886", "issues/1886", "gh-1886", "wip/Issue-1886"])
    assert.equal(namesIssue(name, 1886), true, name);
});

test("a number that is part of something else does not name the issue", () => {
  const not = [
    ["fix/494-place-cue", 49], ["fix/494-place-cue", 4], ["perf/18860-clip", 1886], ["claude/pre-rc-0112-49825d8c1", 112], ["claude/pre-rc-0112-49825d8c1", 49],
    ["release/0.1.6", 6], ["release/0.1.6", 0], ["wip/modular-pixar-rider-v134-checkpoint", 134], ["fix/top-10-list", 10], ["trial/ue59-agent-trial", 59],
    ["snapshot/reno-rog-coconut-coast-20260906", 20260906], ["sim-unify-pr3", 3], ["backup/2026-12-15", 2026], ["2026-12-15-snapshot", 2026], ["tissue-12", 12],
    ["revert-607-fix/494-place-cue", 494], ["revert-607-494-place-cue", 607],
  ];
  for (const [name, number] of not) assert.equal(namesIssue(name, number), false, `${name} for #${number}`);
});

test("a pushed branch with no pull request is work started on its issue", async () => {
  const gh = github({ [REPO]: [branch("perf/1886-clip-plane-and-post-chain")] });
  const started = await startedWork([issue(1886), issue(1887)], gh.graphql);
  assert.deepEqual([...started], [[`${REPO}#1886`, { prs: [], branches: [{ name: "perf/1886-clip-plane-and-post-chain", url: `https://github.com/${REPO}/tree/perf/1886-clip-plane-and-post-chain`, updated_at: "2026-12-15T15:21:01Z" }] }]]);
});

test("a branch with an open pull request counts as that pull request, linked or not", async () => {
  const gh = github({ [REPO]: [branch("perf/1886-clip-plane", { open: [1900] })] });
  const started = await startedWork([issue(1886)], gh.graphql);
  assert.deepEqual(started.get(`${REPO}#1886`), { branches: [], prs: [{ repo: REPO, number: 1900, title: "PR 1900", url: `https://github.com/${REPO}/pull/1900`, draft: true, state: "OPEN" }] });
});

test("a branch whose pull requests are all merged or closed is finished work, not in flight", async () => {
  // fix/494-place-cue carried the closed PR #607 while its issue was still open (2026-12-15).
  const gh = github({ [REPO]: [branch("fix/494-place-cue", { prs: 1 })] });
  assert.equal((await startedWork([issue(494)], gh.graphql)).size, 0);
});

test("branches that only contain the number are ignored", async () => {
  const gh = github({ [REPO]: [branch("claude/pre-rc-0112-49825d8c1"), branch("fix/494-place-cue")] });
  assert.equal((await startedWork([issue(49)], gh.graphql)).size, 0);
});

test("a branch name is escaped in its link", async () => {
  const gh = github({ "o/r": [branch("fix/12-what?#now")] });
  assert.equal((await startedWork([issue(12, "o/r")], gh.graphql)).get("o/r#12").branches[0].url, "https://github.com/o/r/tree/fix/12-what%3F%23now");
});

const many = (n = MORE + 1) => Array.from({ length: n }, (_, i) => branch(`chore/unrelated-${i}`));

test("issues are asked about in chunks, across repos, each in its own repo", async () => {
  const issues = [...Array.from({ length: CHUNK + 5 }, (_, i) => issue(100 + i)), issue(7, "adamofmoore/foldhaus")];
  const gh = github({ [REPO]: [...many(), branch("fix/129-last")], "adamofmoore/foldhaus": [branch("7-coach"), branch("fix/129-not-this-repo")] });
  const started = await startedWork(issues, gh.graphql);
  assert.deepEqual(gh.calls.map((c) => c.length), [CHUNK, 6]);
  assert.deepEqual([...started.keys()], [`${REPO}#129`, "adamofmoore/foldhaus#7"]);
  assert.deepEqual(started.get(`${REPO}#129`).branches.map((b) => b.name), ["fix/129-last"]);
});

test("preflight skips per-issue queries when a repo has at most MORE branches and none match", async () => {
  const issues = Array.from({ length: 30 }, (_, i) => issue(100 + i));
  const gh = github({ [REPO]: [branch("main"), branch("chore/unrelated")] });
  const started = await startedWork(issues, gh.graphql);
  assert.equal(started.size, 0);
  assert.equal(gh.preflights.length, 1);
  assert.equal(gh.calls.length, 0);
});

test("preflight narrows a multi-issue repo to only issues whose number matches a branch name", async () => {
  const issues = [...Array.from({ length: 30 }, (_, i) => issue(100 + i)), issue(7, "adamofmoore/foldhaus")];
  const gh = github({ [REPO]: [branch("main"), branch("fix/129-last")], "adamofmoore/foldhaus": [branch("7-coach")] });
  const started = await startedWork(issues, gh.graphql);
  assert.equal(gh.preflights.length, 1);
  assert.deepEqual(gh.preflights[0].map((p) => p.repo), [REPO]);
  assert.deepEqual(gh.calls.map((c) => c.map((a) => `${a.repo}#${a.number}`)), [[`${REPO}#129`, "adamofmoore/foldhaus#7"]]);
  assert.deepEqual([...started.keys()], [`${REPO}#129`, "adamofmoore/foldhaus#7"]);
});

test("a number matching more branches than one page holds is paged to the end", async () => {
  // Issue #1 in a busy repo: hundreds of branches contain a 1, and the one named for it is
  // last. Pages after the first are larger, so a long list takes few requests.
  const noise = Array.from({ length: MATCHES + MORE + 3 }, (_, i) => branch(`chore/bump-v1-${String.fromCharCode(97 + (i % 26))}${i}x`));
  const gh = github({ "o/r": [...noise, branch("1-first-issue")] });
  const started = await startedWork([issue(1, "o/r"), issue(900, "o/r")], gh.graphql);
  assert.deepEqual(started.get("o/r#1").branches.map((b) => b.name), ["1-first-issue"]);
  assert.deepEqual(gh.calls.map((c) => c.map((a) => `${a.number}@${a.offset}`)), [["1@0", "900@0"], [`1@${MATCHES}`], [`1@${MATCHES + MORE}`]]);
  assert.deepEqual(gh.calls.map((c) => c.map((a) => a.first)), [[MATCHES, MATCHES], [MORE], [MORE]]);
});

test("a branch list that says there is more but does not advance fails instead of asking forever", async () => {
  let calls = 0;
  const stuck = async () => { if (++calls > 5) throw new Error("still asking"); return { q0: { refs: { pageInfo: { hasNextPage: true, endCursor: "20" }, nodes: [] } } }; };
  await assert.rejects(startedWork([issue(1)], stuck), /did not advance past cursor 20/);
  assert.equal(calls, 2);
});

test("a request GitHub cannot run is retried in halves, down to one issue", async () => {
  const wentWrong = () => graphqlError([{ message: "Something went wrong while executing your query on 2026-10-22T15:12:44Z." }]);
  const logs = [];
  const gh = github({ [REPO]: [...many(), branch("fix/103-x")] }, (asks, _, kind) => (kind === "issue" && asks.length > 1 ? wentWrong() : undefined));
  const started = await startedWork([issue(101), issue(102), issue(103), issue(104)], gh.graphql, { log: (m) => logs.push(m) });
  assert.deepEqual([...started.keys()], [`${REPO}#103`]);
  assert.deepEqual(gh.calls.map((c) => c.length), [4, 2, 1, 1, 1, 1]);
  assert.equal(logs.length, 2);

  const always = github({ [REPO]: many() }, (_, __, kind) => (kind === "issue" ? wentWrong() : undefined));
  await assert.rejects(startedWork([issue(101), issue(102)], always.graphql), /Something went wrong/);
});

test("a preflight query failure halves the batch and falls back to per-issue lookup for one repo", async () => {
  const wentWrong = () => graphqlError([{ message: "Something went wrong while executing your query." }]);
  const logs = [];
  const gh = github(
    { "o/a": [branch("fix/1-a")], "o/b": [branch("fix/2-b")] },
    (_, __, kind) => (kind === "preflight" ? wentWrong() : undefined),
  );
  const started = await startedWork([issue(1, "o/a"), issue(10, "o/a"), issue(2, "o/b"), issue(20, "o/b")], gh.graphql, { log: (m) => logs.push(m) });
  assert.deepEqual(gh.preflights.map((p) => p.length), [2, 1, 1]);
  assert.deepEqual([...started.keys()], ["o/a#1", "o/b#2"]);
  assert.equal(logs.length, 1);
});

test("any other failure passes through untouched, so a rejected token still signs the user out", async () => {
  const rejected = Object.assign(new Error("GitHub rejected the token"), { code: 401 });
  const gh = github({}, () => rejected);
  await assert.rejects(startedWork([issue(1), issue(2)], gh.graphql), (e) => e === rejected);
  assert.equal(gh.preflights.length + gh.calls.length, 1);
});

test("a repository GitHub does not return fails the lookup instead of reading as no branches", async () => {
  await assert.rejects(startedWork([issue(1)], async () => ({ q0: null })), /no repository for trainerroad\/coconut-coast-unreal/);
  await assert.rejects(startedWork([issue(1), issue(2)], async () => ({ r0: null })), /no repository for trainerroad\/coconut-coast-unreal/);
});

test("no issues, no requests", async () => {
  const gh = github({});
  assert.equal((await startedWork([], gh.graphql)).size, 0);
  assert.equal(gh.calls.length, 0);
});

test("deduplicates duplicate open PRs across branches and caches large repos to skip repeat preflight", async () => {
  const gh = github({
    [REPO]: [branch("fix/12-one", { open: [77] }), branch("fix/12-two", { open: [77] })],
    "o/big": [...many(), branch("fix/5-big")],
  });
  const largeRepos = new Map();
  const r1 = await startedWork([issue(12), issue(5, "o/big"), issue(6, "o/big")], gh.graphql, { largeRepos });
  assert.equal(r1.get(`${REPO}#12`).prs.length, 1, "same PR from two branches is deduplicated");
  assert.equal(gh.preflights.length, 1, "big repo preflighted once");
  assert.ok(largeRepos.has("o/big"));

  const r2 = await startedWork([issue(5, "o/big"), issue(6, "o/big")], gh.graphql, { largeRepos });
  assert.equal(r2.get("o/big#5").branches[0].name, "fix/5-big");
  assert.equal(gh.preflights.length, 1, "cached large repo skips redundant preflight");
});
