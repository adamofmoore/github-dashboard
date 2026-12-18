<div align="center">

<a href="https://adamofmoore.github.io/github-dashboard/"><img src="docs/favicon.svg" width="96" height="96" alt="GitHub Dashboard icon"></a>

# GitHub Dashboard

**Count what you shipped.**

A local dashboard of your own GitHub activity: assigned issues, open pull requests,<br>
and what you opened, merged and closed each day.

[**Website**](https://adamofmoore.github.io/github-dashboard/) · [Quick start](#quick-start) · [Get it](#get-it) · [How it counts](#how-it-counts) · [Fork it](#dont-like-something-fork-it) · [Tips](#tips)

[![License: MIT](https://img.shields.io/badge/license-MIT-5cb8ff?style=flat-square&labelColor=0b1118)](LICENSE)
[![Node 22.12 or newer](https://img.shields.io/badge/node-%E2%89%A5%2022.12-7ee787?style=flat-square&labelColor=0b1118)](#quick-start)
[![No dependencies](https://img.shields.io/badge/dependencies-0-d2a8ff?style=flat-square&labelColor=0b1118)](#overview)
[![Releases: rolling on main](https://img.shields.io/badge/release-rolling%20on%20main-ffb454?style=flat-square&labelColor=0b1118)](#get-it)
[![Forks](https://img.shields.io/github/forks/adamofmoore/github-dashboard?style=flat-square&labelColor=0b1118&color=5cb8ff)](https://github.com/adamofmoore/github-dashboard/fork)
[![Last commit](https://img.shields.io/github/last-commit/adamofmoore/github-dashboard?style=flat-square&labelColor=0b1118&color=5cb8ff)](https://github.com/adamofmoore/github-dashboard/commits/main)

<a href="https://adamofmoore.github.io/github-dashboard/"><img src="docs/screenshot.png" width="100%" alt="The dashboard in dark mode: tiles for Today, Yesterday, Last 7 days and Last 30 days above a list of assigned issues and a list of pull requests with their review status"></a>

<sub>Sample data from demo mode. Yours shows your own account.</sub>

</div>

## Overview

GitHub Dashboard runs on your own machine and asks GitHub for your activity with a token you already have. There is no hosted service and nothing to sign up for.

- **Four numbers a day.** PRs merged, PRs opened, issues opened and issues closed, midnight to midnight in your own time zone, with a per-day average and how today compares to yesterday.
- **What is on your plate.** Every open issue assigned to you and every open pull request you wrote, with review status, failing checks and conflicts.
- **Pickup order.** Assigned issues sorted into zones, so the top of the list is the thing that hurts most to leave.
- **Your account, your machine.** Tokens, sessions and cached activity live in the gitignored `cache/` folder. Nothing personal is committed.
- **No dependencies.** The server is plain Node. There is no install step.
- **Dark and light themes.**

## Quick start

```sh
git clone https://github.com/adamofmoore/github-dashboard
cd github-dashboard
./start.sh
```

`./start.sh` starts the server if it is not already running and opens http://localhost:4747.

- **Signed in already?** If the GitHub CLI is signed in on this machine, so are you. The server reads `gh auth token`.
- **Needs** Node 22.12 or newer (the tests `require()` the server's ES modules).
- **Built and tested on a Mac.**
- **Want a look first?** `DEMO=1 ./start.sh` serves sample data and never contacts GitHub. See [Demo mode](#demo-mode).

## Get it

| Option | Details |
|---|---|
| **Clone** | `git clone https://github.com/adamofmoore/github-dashboard` |
| **Fork** | `gh repo fork adamofmoore/github-dashboard --clone` |
| **Download** | [ZIP of `main`](https://github.com/adamofmoore/github-dashboard/archive/refs/heads/main.zip) |
| **Releases** | None are tagged. `main` is always the current version. |
| **License** | [MIT](LICENSE) |
| **Website** | https://adamofmoore.github.io/github-dashboard/ |

## Share with others

Others sign in with their own GitHub account and see their own numbers. Their token is stored in `cache/sessions.json` on this machine (mode 600). Put the server behind HTTPS (e.g. Tailscale Serve or a local TLS proxy) before sharing tokens over a network; plain HTTP sends tokens in cleartext.

1. Put the server on the network: `HOST=0.0.0.0 ./start.sh`, then share `http://<your-lan-ip>:4747`.
2. Pick a sign-in method:

| Method | Setup |
|---|---|
| **Pasted token** (works now) | They create a classic PAT with `repo` + `read:org` and paste it on the sign-in screen. |
| **One-click "Sign in with GitHub"** | Create an OAuth App at github.com/settings/developers, tick *Enable Device Flow*, then put `GITHUB_CLIENT_ID=<client id>` in a `.env` file next to `start.sh`. No client secret is needed for device flow. |

Only the owner session (localhost with `gh`) sees the "Cloned on this Mac" repo group. Guests see repos from their own activity.

## Configuration

All optional. Put them in a `.env` file next to `start.sh`.

| Setting | What it does |
|---|---|
| `HOST=0.0.0.0` | Accept sign-ins from the network. Default `127.0.0.1`. |
| `ALLOWED_HOSTS` | Optional comma-separated extra hostnames allowed when `HOST` is loopback (behind a reverse proxy). |
| `PORT=4747` | The port the server listens on. |
| `GITHUB_CLIENT_ID` | Enables one-click device-flow sign-in. |
| `REPO_ROOTS=~,~/Studio` | Comma-separated folders scanned for local clones (depth 6). |
| `REPO_SKIP=Dropbox (Personal),TrainerRoad Dropbox` | Extra folder names to skip while scanning. |

## How it counts

Days are local midnight to midnight (server timezone). The day math lives in `public/dates.js` and is pinned by `test/dates.test.js`.

| Number | What counts |
|---|---|
| **PRs merged** | Pull requests authored by me that merged that day. |
| **PRs opened** | Pull requests authored by me that opened that day. |
| **Issues opened** | Issues created by me that day. |
| **Issues closed** | Issues assigned to me that closed that day. |

| List | Query | Extra |
|---|---|---|
| **Assigned issues** | `assignee:me is:issue is:open` | In-flight = has an open linked PR, or a pushed branch named for the issue (`fix/123-short-name`, `issue-123`) that has no PR yet or an open one. |
| **My open PRs** | `author:me is:pr is:open` | In review = not draft. |

**Normalize for work week.** The work week is Monday to Thursday. Per-day averages divide by work days only, and *Yesterday* means the previous work day. On a Monday that is the prior week's Thursday.

<details>
<summary><b>Pickup order</b>: how assigned issues are sorted</summary>

<br>

Every open assigned issue gets a zone from its labels, then its title, then its first body line (`public/triage.js`). A high-priority label wins outright. Otherwise the rules check tracking and feature framing, explicit decisions, critical, broken instruments, accessibility and cleanup, with correctness debt as the default.

| Zone | What lands there |
|---|---|
| **Flagged high priority** | Labelled high priority on GitHub. Sits above everything else until the label comes off. |
| **Critical** | A user hits it, the whole team is blocked, or a secret is exposed. |
| **Broken instruments** | Gates, tests and tools that report the wrong thing. |
| **Correctness debt** | Real defects with a bounded blast radius. The default. |
| **Accessibility** | Keyboard, focus and screen-reader work, plus the primitives underneath them. |
| **Decisions and cleanup** | Policy calls, sequencing waits and dead code. |
| **Plans and features** | Tracking issues, roadmaps and new capability. Nothing is broken. |

The list refetches every 2 minutes, and **Refresh list** pulls it now. `node --test "test/*.test.js"` pins the rules.

</details>

<details>
<summary><b>Data and settings</b>: what is cached and where</summary>

<br>

- Past days cache per token in `cache/days-<login>-<hash>.json` (mode 600). Today is refetched at most every 90s.
- A past day is only reused once it was fetched *after* that day ended, so a day first cached mid-evening is refetched once and then settles.
- A background loop keeps the last 370 days warm for every signed-in user.
- Repo filter, preset, custom range, and theme live in the browser's localStorage.

</details>

## Demo mode

`DEMO=1 ./start.sh` serves deterministic fake data (user `octocat`, `acme/*` repos) without touching GitHub.

The screenshot at the top comes from this mode. A GitHub Action regenerates it whenever `public/` or `demo.mjs` changes on main and opens a PR to merge. Merge that PR with **Rebase and merge**: the commit is written as the repo owner, and a squash merge would credit it to `github-actions[bot]` instead. To render it locally: `node scripts/screenshot.mjs` (needs `npm i playwright`).

## Don't like something? Fork it

This is a personal dashboard, not a shared project, so the repo takes no issues and no pull requests from anyone but me. That isn't a brush-off: a fork is your own copy, and you can do whatever you want with it.

```sh
gh repo fork adamofmoore/github-dashboard --clone
```

- **Change what counts.** Redefine opened, merged and closed, or add a number of your own.
- **Rewrite the pickup order.** Your zones, your labels, your idea of urgent.
- **Set your own week.** Five days, four days, weekends. It's your calendar.
- **Ship your own build.** Rename it, restyle it, run it for your team or publish it as yours.

How the repo is set up:

- Issues are switched off.
- Opening a pull request is limited to me in the repo settings.

## Development

| Task | How |
|---|---|
| **Run the tests** | `node --test "test/*.test.js"` |
| **Edit the landing page** | `docs/index.html`, served by GitHub Pages from the `docs/` folder on main. `test/site.test.js` pins its links and assets. |
| **Refresh the screenshot** | `node scripts/screenshot.mjs` |

## Tips

Free, and staying that way. If it saved you time, you can leave a tip:

[**PayPal**](https://paypal.me/adamofmoore) · [**Venmo**](https://venmo.com/u/AdamOfMoore) · [**Cash App**](https://cash.app/$AdamOfMoore)

## License

[MIT](LICENSE). Keep the license notice and the rest is up to you.

<div align="center">
<sub>An independent project, not affiliated with GitHub, Inc.</sub>
</div>
