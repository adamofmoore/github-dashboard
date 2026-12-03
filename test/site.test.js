// Pins the GitHub Pages landing page (docs/index.html): every link, anchor and asset it
// points at exists, and the claims it makes about the repo stay true.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const html = read("docs/index.html");
const attrs = (name) => [...html.matchAll(new RegExp(`\\s${name}="([^"]*)"`, "g"))].map((m) => m[1]);

const REPO = "https://github.com/adamofmoore/github-dashboard";
const SITE = "https://adamofmoore.github.io/github-dashboard/";
const TIPS = ["https://paypal.me/adamofmoore", "https://venmo.com/u/AdamOfMoore", "https://cash.app/$AdamOfMoore"];

test("in-page anchors point at ids that exist", () => {
  const ids = new Set(attrs("id"));
  const anchors = attrs("href").filter((h) => h.startsWith("#"));
  assert.ok(anchors.length > 0);
  for (const a of anchors) assert.ok(ids.has(a.slice(1)), `no element with id ${a}`);
});

test("external links go to this repo or a tip page, and the license link has a file behind it", () => {
  const external = attrs("href").filter((h) => /^https?:/.test(h));
  assert.ok(external.includes(`${REPO}/fork`), "fork link missing");
  for (const h of external) assert.ok(h === SITE || h === REPO || h.startsWith(`${REPO}/`) || h.startsWith(`${REPO}#`) || TIPS.includes(h), `unexpected link ${h}`);
  assert.ok(external.includes(`${REPO}/blob/main/LICENSE`));
  assert.match(read("LICENSE"), /^MIT License/);
});

test("local assets exist, and nothing loads from another origin", () => {
  const local = [...attrs("src"), ...attrs("href")].filter((u) => !u.startsWith("#") && !/^https?:/.test(u));
  assert.deepEqual(local.sort(), ["favicon.svg", "screenshot.png"]);
  for (const u of local) assert.ok(fs.existsSync(path.join(root, "docs", u)), `docs/${u} is missing`);
  assert.deepEqual(attrs("content").filter((u) => /^https?:/.test(u)), [SITE, `${SITE}screenshot.png`], "og:url and og:image must point at this site");
  assert.equal(attrs("src").filter((u) => /^https?:/.test(u)).length, 0, "the page must not load remote scripts, fonts or images");
  // Pages must serve docs/ as-is rather than run it through Jekyll.
  assert.ok(fs.existsSync(path.join(root, "docs/.nojekyll")));
});

test("the four counts start on the Last 7 days sample the toggle returns to", () => {
  const shown = Object.fromEntries([...html.matchAll(/<dd class="num" data-k="(\w+)">(\d+)<\/dd>/g)].map((m) => [m[1], Number(m[2])]));
  const row = html.match(/"7d": \{ merged: (\d+), opened: (\d+), issuesOpened: (\d+), issuesClosed: (\d+) \}/);
  assert.ok(row, "7d sample row not found");
  assert.deepEqual(shown, { merged: Number(row[1]), opened: Number(row[2]), issuesOpened: Number(row[3]), issuesClosed: Number(row[4]) });
});

test("no block that waits to be scrolled into view is clipped itself", () => {
  // IntersectionObserver never reports a fully clipped element, so a clip-path on a .reveal
  // block would leave it hidden for good. The clip belongs on a child of the observed block.
  const css = html.slice(html.indexOf("<style>"), html.indexOf("</style>"));
  const clipped = [...css.matchAll(/([^{}]+)\{[^{}]*clip-path:\s*inset\([^)]*100%[^{}]*\}/g)].map((m) => m[1].trim());
  assert.ok(clipped.length > 0, "expected some clip-path entrances");
  for (const sel of clipped) assert.doesNotMatch(sel, /\.reveal\s*$/, `${sel} clips an observed block`);
});

test("the site, the README and the Sponsor button all offer the same three tip links", () => {
  const onSite = attrs("href").filter((h) => TIPS.includes(h));
  assert.deepEqual(onSite, TIPS);
  const funding = read(".github/FUNDING.yml");
  const inFunding = [...funding.matchAll(/^\s*-\s*"([^"]+)"\s*$/gm)].map((m) => m[1]);
  assert.deepEqual(inFunding, TIPS);
  const readme = read("README.md");
  for (const url of TIPS) assert.ok(readme.includes(url), `README is missing ${url}`);
});

test("the page's favicon is the app's favicon", () => {
  assert.equal(read("docs/favicon.svg"), read("public/favicon.svg"));
});

test("the commands on the page are the ones the README documents", () => {
  const readme = read("README.md");
  assert.ok(readme.includes(SITE), "README does not link to the site");
  for (const cmd of ["./start.sh", "DEMO=1 ./start.sh", 'node --test "test/*.test.js"']) {
    assert.ok(html.includes(cmd), `page is missing ${cmd}`);
    assert.ok(readme.includes(cmd), `README is missing ${cmd}`);
  }
  assert.ok(fs.existsSync(path.join(root, "start.sh")));
});

test("the pickup-order illustration names the real zones, in order", () => {
  const { ZONES } = require("../public/triage.js");
  const shown = [...html.matchAll(/<div class="zone"[^>]*><i><\/i><b>([^<]+)<\/b>/g)].map((m) => m[1]);
  assert.deepEqual(shown, ZONES.map((z) => z.name));
});
