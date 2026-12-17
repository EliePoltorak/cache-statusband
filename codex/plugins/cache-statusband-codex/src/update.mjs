#!/usr/bin/env node
// The auto-update worker, started detached by the Codex SessionStart hook (--port codex) and by the
// Grok status line (--port grok). It never delays either: it runs at the lowest priority with a
// 5-minute deadline, and when anything is unsure it does nothing.
//
// The Codex hook and its background worker run NO git: a hook Codex trusts never acts on a checkout the user controls. It
// only learns from GitHub's API that a newer commit passed its checks, and records it so the hook
// can show a notice whose command makes the installer refuse any other commit.
// The Grok side runs from the clone itself (anything the clone's git config could launch, the clone
// already launches), so it fast-forwards that clone.
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { constants as osConstants, setPriority, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { renameWithRetry } from "./atomic.mjs";
import { acquireLock } from "./lock.mjs";
import { hasControl } from "./sanitize.mjs";
import { findOnPath } from "./usage.mjs";

// Hard-coded: there is no environment or setting that points the updater at another place.
export const API = "https://api.github.com/repos/EliePoltorak/cache-statusband";
const UPSTREAM_GIT = "https://github.com/EliePoltorak/cache-statusband.git";
export const REPO_RUNS = "https://github.com/EliePoltorak/cache-statusband/actions/runs/";
// The branch-protection checks. Naming them here makes an old installed worker refuse a tip that
// lacks one, and any check added later is enforced because every github-actions run must pass.
export const REQUIRED_CHECKS = ["Claude plugin tests", "Codex and Grok on ubuntu-latest", "Codex and Grok on windows-latest"];
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DEADLINE_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30_000;
// Longer than the deadline, so a lock is only reclaimed from a worker that is already gone.
const LOCK_STALE_MS = DEADLINE_MS + 60_000;
const SHA = /^[0-9a-f]{40}$/;

export function codexPaths(home) {
  const folder = join(home, "cache-statusband-codex");
  return { config: join(folder, "update.json"), state: join(folder, "update-state.json") };
}

// When a check is due (the hook and the worker share this; the Grok status line keeps its own copy of
// the same rule). A state dated in the future (the clock went back) does not hold the throttle.
export function checkDue(state, now = Date.now()) {
  const last = state?.lastCheck;
  return !(typeof last === "number" && Number.isFinite(last) && last <= now && now - last < CHECK_INTERVAL_MS);
}

export async function readState(path) {
  try {
    const state = JSON.parse(await readFile(path, "utf8"));
    return state && typeof state === "object" && !Array.isArray(state) ? state : null;
  } catch {
    return null;
  }
}

// update.json as install.ps1 writes it; anything else means no check and no notice.
export async function readCodexConfig(home) {
  try {
    const config = JSON.parse(await readFile(codexPaths(home).config, "utf8"));
    if (config?.version !== 1 || typeof config.clone !== "string" || !absolute(config.clone) || hasControl(config.clone)
      || typeof config.installed !== "string" || !SHA.test(config.installed) || typeof config.cliLink !== "boolean") return null;
    return { clone: config.clone, installed: config.installed, cliLink: config.cliLink };
  } catch {
    return null;
  }
}

// A drive or share path (never relative to the current folder or drive), or a rooted path off Windows.
function absolute(path) {
  return /^([a-zA-Z]:[\\/]|[\\/]{2}[^\\/])/.test(path) || (process.platform !== "win32" && path.startsWith("/"));
}

// One PowerShell single-quoted literal: nothing inside it is expanded. PowerShell reads the typographic
// quotes U+2018 U+2019 U+201A U+201B as single quotes too, so each of them is doubled like '.
const quote = (value) => `'${String(value).replace(/['\u2018\u2019\u201A\u201B]/g, "$&$&")}'`;

// The commit the last daily check vouched for, when it is for this very install and is not the one
// installed already; otherwise null. The notice and --install both go by this one rule.
export function pendingInstall(config, state) {
  const pending = state?.version === 1 && state.installed === config.installed && state.pendingInstall === state.verified ? state.pendingInstall : null;
  return typeof pending === "string" && SHA.test(pending) && pending !== config.installed ? pending : null;
}

// The notice (owner approval pending on this wording: keep it in this one function so it can be swapped).
// The command is this very script, as installed beside the hook that shows the notice.
export function noticeText({ sha, codexHome }) {
  const script = fileURLToPath(import.meta.url);
  if (hasControl(script) || hasControl(codexHome)) return null;
  return `cache-statusband: version ${sha.slice(0, 7)} passed its checks. Re-review hooks in /hooks after installing if prompted. Install in PowerShell:\nnode ${quote(script)} --install --revision ${sha} --home ${quote(codexHome)}`;
}

async function getJson(fetchImpl, url) {
  const response = await fetchImpl(url, {
    headers: { accept: "application/vnd.github+json", "user-agent": "cache-statusband-update", "x-github-api-version": "2022-11-28" },
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

// Why a tip's check runs do not clear it, or null when they do. Only runs of this repo's own
// GitHub Actions count, either way: a run from another app or repo can neither block nor stand in.
function checksProblem(runs) {
  const latest = new Map();
  for (const run of runs) {
    if (run?.app?.slug !== "github-actions" || typeof run.name !== "string" || typeof run.details_url !== "string" || !run.details_url.startsWith(REPO_RUNS)) continue;
    const seen = latest.get(run.name);
    if (!seen || Number(run.id) > Number(seen.id)) latest.set(run.name, run);
  }
  for (const name of REQUIRED_CHECKS) if (!latest.has(name)) return `required check "${name}" is missing`;
  for (const [name, run] of latest) {
    if (run.status !== "completed" || run.conclusion !== "success") return `check "${name}" has not passed (${run.status === "completed" ? run.conclusion : run.status})`;
  }
  return null;
}

// { sha } when upstream main's head passed every check. Otherwise { reason, unsure }: unsure is set
// when the API could not be read, so what was known before is kept; a tip that is red or still
// running is a definite no (never an older commit: it waits for the next daily check).
export async function verifiedTip(fetchImpl = fetch) {
  let sha;
  let body;
  try {
    sha = (await getJson(fetchImpl, `${API}/commits/main`))?.sha;
    if (typeof sha !== "string" || !SHA.test(sha)) return { reason: "the API did not report a commit id for main", unsure: true };
    body = await getJson(fetchImpl, `${API}/commits/${sha}/check-runs?per_page=100`);
  } catch (error) {
    return { reason: `could not read upstream: ${error?.message ?? error}`, unsure: true };
  }
  if (!Array.isArray(body?.check_runs) || !Number.isSafeInteger(body.total_count) || body.total_count < body.check_runs.length) return { reason: "the API's check list has an unexpected shape", unsure: true };
  // shortcut: more than 100 runs on one commit is not paged through; it is treated as unsure.
  if (body.total_count > body.check_runs.length) return { reason: "the commit has more check runs than one page holds", unsure: true };
  const problem = checksProblem(body.check_runs);
  return problem ? { reason: problem, unsure: false } : { sha };
}

// Codex only: the installed commit is behind the verified one and the change touches codex/.
// shortcut: GitHub lists at most 300 files of a comparison; a change under codex/ only beyond them is missed, so no notice.
export async function codexUpdateAvailable(installed, sha, fetchImpl = fetch) {
  try {
    const body = await getJson(fetchImpl, `${API}/compare/${installed}...${sha}`);
    return body?.status === "ahead" && Array.isArray(body.files) && body.files.some((file) => typeof file?.filename === "string" && file.filename.startsWith("codex/"));
  } catch {
    return false;
  }
}

// A random name made exclusively (never a predictable one, never through a link) in the same folder, then renamed.
async function writeState(path, state) {
  const temporary = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  let created = false;
  try {
    await writeFile(temporary, `${JSON.stringify(state)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    created = true;
    await renameWithRetry(temporary, path);
  } finally {
    if (created) await unlink(temporary).catch(() => {});
  }
}

export async function runUpdate({ port, home, statePath, clone, now = Date.now(), fetchImpl = fetch, runGit, env = process.env } = {}) {
  const deadlineAt = Date.now() + DEADLINE_MS;
  let config = null;
  if (port === "codex") {
    config = home ? await readCodexConfig(home) : null;
    if (!config) return null;
    statePath = codexPaths(home).state;
  } else if (!(port === "grok" && statePath && clone)) {
    return null;
  }
  let lock;
  try {
    lock = await acquireLock(`${statePath}.lock`, { staleMs: LOCK_STALE_MS });
  } catch {
    return null;
  }
  if (!lock) return null;
  try {
    // Re-read under the lock: a worker that was started on a stale reading stops here.
    const previous = await readState(statePath);
    if (!checkDue(previous, now)) return null;
    const base = { version: 1, ...(config ? { installed: config.installed } : {}) };
    const sameInstall = !config || (previous?.version === 1 && previous.installed === config.installed);
    const known = { verified: sameInstall ? previous?.verified ?? null : null, pendingInstall: sameInstall ? previous?.pendingInstall ?? null : null };
    // The day's check is recorded before any network step, so a worker that dies still counts.
    await writeState(statePath, { ...base, lastCheck: now, ...known, result: "started" });
    const tip = await verifiedTip(fetchImpl);
    let outcome;
    if (!tip.sha) {
      outcome = { ...(tip.unsure ? known : { verified: null, pendingInstall: null }), result: tip.reason };
    } else if (config) {
      const pending = tip.sha !== config.installed && await codexUpdateAvailable(config.installed, tip.sha, fetchImpl);
      outcome = { verified: tip.sha, pendingInstall: pending ? tip.sha : null, result: pending ? "update available" : "no update" };
    } else {
      const git = runGit ?? gitRunner(clone, env, deadlineAt);
      try {
        outcome = { verified: tip.sha, result: fastForward({ clone, sha: tip.sha, git, env }) };
      } finally {
        git.cleanup?.();
      }
    }
    const final = { ...base, lastCheck: now, ...outcome };
    await writeState(statePath, final);
    return final;
  } finally {
    await lock.release();
  }
}

// ---- Grok: fast-forward the clone to the verified commit ----

// git and pwsh are looked up by the shared PATH finder: full-path entries only (a bare name would be
// looked up in the current folder first on Windows, and the status line runs in the open repository).
const EXE_ENDING = process.platform === "win32" ? [".exe"] : [""];

function gitRunner(clone, env, deadlineAt, files) {
  const exe = findOnPath(env, "git", EXE_ENDING, files);
  // An empty folder as the hooks path (no hook of the clone runs, whatever it holds) and an empty
  // attributes file standing in for the user's global one (so only the clone's own attributes can name a filter).
  const scratch = mkdtempSync(join(tmpdir(), "csb-git-"));
  const noHooks = join(scratch, "hooks");
  const noAttributes = join(scratch, "attributes");
  mkdirSync(noHooks);
  writeFileSync(noAttributes, "");
  // GIT_NO_REPLACE_OBJECTS: a replace ref in the clone must not swap the verified commit's content for another.
  const childEnv = { ...env, GIT_NO_REPLACE_OBJECTS: "1", GIT_ATTR_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", NoDefaultCurrentDirectoryInExePath: "1" };
  // A git hook or IDE can leave these set for its own repository. Always inspect the intended clone.
  for (const key of Object.keys(childEnv)) {
    if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|PREFIX|NAMESPACE|ATTR_SOURCE|CONFIG)$/i.test(key)) delete childEnv[key];
  }
  const run = (args) => {
    if (!exe) return { ok: false, out: "", err: "git was not found on PATH" };
    const left = deadlineAt - Date.now();
    if (left <= 0) return { ok: false, out: "", err: "out of time" };
    const result = spawnSync(exe, ["-c", "core.askPass=", "-c", `core.hooksPath=${noHooks}`, "-c", `core.attributesFile=${noAttributes}`, "-c", "core.fsmonitor=false", "-c", "protocol.ext.allow=never", "-c", "merge.verifySignatures=false", ...args], {
      cwd: clone, env: childEnv, encoding: "utf8", shell: false, windowsHide: true, timeout: Math.min(left, 120_000), maxBuffer: 1 << 20,
    });
    const output = String(result.stdout ?? "");
    return { ok: result.status === 0, status: result.status, out: args.includes("-z") ? output : output.trim(), err: String(result.stderr || result.error?.message || "").trim().split(/\r?\n/)[0] };
  };
  run.cleanup = () => rmSync(scratch, { recursive: true, force: true });
  return run;
}

function sameFolder(a, b) {
  try {
    const [x, y] = [realpathSync.native(a), realpathSync.native(b)];
    return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
  } catch {
    return false;
  }
}

const notTop = "the clone is not the top folder of a git checkout";

// A filter driver in the clone's own config could rewrite checked-out files while HEAD still names the verified commit.
function filterProblem(git) {
  const filters = git(["config", "--local", "--includes", "--get-regexp", "^filter\\."]);
  if (!filters.ok && filters.status !== 1) return "could not inspect the clone's git filters";
  return filters.ok && filters.out ? "the clone's own git config defines a filter driver (filter.*), which could rewrite checked-out files" : null;
}

// A filter driver only runs for a path some attributes file gives `filter=`. The user's global and system
// attributes are switched off in gitRunner; this reads the rest: the clone's .git/info/attributes and the
// .gitattributes files in the worktree, index, HEAD and incoming commit. Unsetting (-filter) is fine.
const filterAttribute = (text) => text.split(/\r?\n/).some((line) => !line.trimStart().startsWith("#") && line.trim().split(/\s+/).slice(1).some((attribute) => /^filter(=|$)/.test(attribute)));

function attributesProblem(git, clone, sha) {
  const info = git(["rev-parse", "--git-path", "info/attributes"]);
  if (!info.ok || !info.out) return "could not locate the clone's info/attributes file";
  try {
    const file = resolve(clone, info.out);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > (1 << 20)) return "cannot safely inspect the clone's .git/info/attributes";
    if (filterAttribute(readFileSync(file, "utf8"))) return "the clone's .git/info/attributes assigns a filter driver (filter=), which could rewrite checked-out files";
  } catch (error) {
    if (error?.code !== "ENOENT") return "could not read the clone's .git/info/attributes";
  }
  // Even git status can run a clean filter, before we know whether this clone is dirty. Check
  // worktree and index attributes first, including ignored files (no --exclude-standard here).
  const attrs = git(["ls-files", "--cached", "--others", "-z", "--", ":(icase,glob)**/.gitattributes"]);
  if (!attrs.ok) return "could not list the checkout's attributes";
  for (const path of attrs.out.split("\0").filter(Boolean)) {
    const indexed = git(["cat-file", "blob", `:${path}`]);
    if (!indexed.ok || hasControl(path)) return "the clone has local changes (untracked or unreadable attributes)";
    try {
      const file = join(clone, path);
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > (1 << 20)) return "cannot safely inspect the checkout's attributes";
      if (filterAttribute(indexed.out) || filterAttribute(readFileSync(file, "utf8"))) return "the checkout's attributes assign a filter driver";
    } catch {
      return "could not read the checkout's attributes";
    }
  }
  for (const rev of sha ? ["HEAD", sha] : ["HEAD"]) {
    const listed = git(["ls-tree", "-r", "-z", "--name-only", rev]);
    if (!listed.ok) return `could not list the files of ${rev === "HEAD" ? "the clone's HEAD" : "the verified commit"}`;
    for (const path of listed.out.split("\0")) {
      if (!/(^|\/)\.gitattributes$/i.test(path)) continue;
      if (hasControl(path)) return "cannot safely inspect an attributes path";
      const file = git(["cat-file", "blob", `${rev}:${path}`]);
      if (!file.ok || filterAttribute(file.out)) return `${rev === "HEAD" ? "the clone's HEAD" : "the verified commit"} assigns a filter driver (filter=) in ${path}, which could rewrite checked-out files`;
    }
  }
  return null;
}

// Both the updater and install.ps1 must inspect the same files under the same git policy.
// Refuse sparse or assume-unchanged entries: a clean status can otherwise hide a modified file.
function checkoutProblem(git, clone, sha) {
  const attributes = attributesProblem(git, clone, sha);
  if (attributes) return attributes;
  const tracked = git(["ls-files", "-v", "-z"]);
  if (!tracked.ok || tracked.out.split("\0").some((entry) => entry && !entry.startsWith("H "))) return "git cannot verify all tracked files (unmerged, sparse or assume-unchanged entries)";
  const status = git(["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"]);
  if (!status.ok) return "git could not report this checkout's state";
  return status.out ? (sha ? "the clone has local changes (not clean)" : "the checkout has uncommitted changes") : null;
}

// The lock is in this worktree's git directory, outside git status and shared by all aliases
// of the checkout (including a linked worktree). Only its holder may remove it. It is not
// age-reclaimed: an installer waiting on Codex may be slow but still reading the checkout.
const checkoutBusy = "the checkout is busy with another cache-statusband update or installation";
function checkoutGuardPath(git) {
  const dir = git(["rev-parse", "--absolute-git-dir"]);
  return dir.ok && absolute(dir.out) && !hasControl(dir.out) ? join(dir.out, "cache-statusband-checkout.lock") : null;
}

function acquireCheckoutGuard(git) {
  const path = checkoutGuardPath(git);
  if (!path) return { problem: "could not locate the checkout lock" };
  const token = randomUUID();
  let fd;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch (error) {
    return { problem: error?.code === "EEXIST" ? checkoutBusy : "could not open the checkout lock" };
  }
  try {
    try {
      writeFileSync(fd, token, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    try { unlinkSync(path); } catch {}
    return { problem: "could not write the checkout lock" };
  }
  return {
    token,
    release() {
      try {
        if (readFileSync(path, "utf8") === token) unlinkSync(path);
      } catch {}
    },
  };
}

// Explicit, local-only installer probes. No fetch, merge, state writes or background work.
function checkoutState(clone, lockOnly = false) {
  const git = gitRunner(clone, process.env, Date.now() + DEADLINE_MS);
  try {
    const top = git(["rev-parse", "--show-toplevel"]);
    if (!top.ok || !sameFolder(top.out, clone)) return { problem: notTop };
    if (lockOnly) {
      const guardPath = checkoutGuardPath(git);
      return guardPath ? { guardPath } : { problem: "could not locate the checkout lock" };
    }
    const head = git(["rev-parse", "HEAD"]);
    if (!head.ok || !SHA.test(head.out)) return { problem: "git could not report this checkout's commit" };
    const problem = filterProblem(git) || checkoutProblem(git, clone);
    return problem ? { problem } : { head: head.out };
  } finally {
    git.cleanup();
  }
}

// Fetches upstream main into a private ref; the caller deletes the ref. Returns the ref or { error }.
function fetchMain(git) {
  const ref = `refs/cache-statusband/update-${randomBytes(8).toString("hex")}`;
  const fetched = git(["fetch", "--no-tags", "--no-write-fetch-head", UPSTREAM_GIT, `+refs/heads/main:${ref}`]);
  return fetched.ok ? { ref } : { error: `could not fetch upstream main: ${fetched.err}` };
}

const diverged = "the clone is not an ancestor of the verified commit (it has diverged)";

// What happened, as one line: "updated" or "up to date", or why not. Applies only a fast-forward of
// a clean clone on main, only to `sha`, and requires HEAD to end up exactly there.
function applyFastForward(git, sha, clone) {
  const branch = git(["symbolic-ref", "--short", "-q", "HEAD"]);
  if (!branch.ok || branch.out !== "main") return "the clone is not on branch main";
  const problem = checkoutProblem(git, clone, sha);
  if (problem) return problem;
  const head = git(["rev-parse", "HEAD"]);
  if (head.ok && head.out === sha) return "up to date";
  if (!git(["merge-base", "--is-ancestor", "HEAD", sha]).ok) return diverged;
  // --no-overwrite-ignore: git refuses rather than replace an ignored file of the user's.
  const merged = git(["merge", "--ff-only", "--no-overwrite-ignore", sha]);
  if (!merged.ok) return `git refused the fast-forward: ${merged.err}`;
  return git(["rev-parse", "HEAD"]).out === sha ? "updated" : "the clone did not end up at the verified commit";
}

// Grok: only to the commit the API vouched for. A commit id is the hash of its content, so a
// rewritten URL or a mirror cannot hand over different code under that id.
function fastForward({ clone, sha, git }) {
  const top = git(["rev-parse", "--show-toplevel"]);
  if (!top.ok || !sameFolder(top.out, clone)) return notTop;
  const filters = filterProblem(git);
  if (filters) return filters;
  const fetched = fetchMain(git);
  if (fetched.error) return fetched.error;
  const got = git(["rev-parse", "--verify", "--quiet", `${fetched.ref}^{commit}`]);
  git(["update-ref", "-d", fetched.ref]);
  if (!got.ok || got.out !== sha) return "the fetched commit differs from the sha the API reported (sha mismatch)";
  const guard = acquireCheckoutGuard(git);
  if (guard.problem) return guard.problem;
  try {
    return applyFastForward(git, sha, clone);
  } finally {
    guard.release();
  }
}

// ---- Codex: the user-invoked install launcher (node <plugin>/src/update.mjs --install --revision <sha> --home <home>) ----

// lastCheck 0 makes the next SessionStart due again; written like the worker writes, under its lock (no lock, no write).
async function recheckNextStart(home) {
  const { state } = codexPaths(home);
  try {
    const lock = await acquireLock(`${state}.lock`, { staleMs: LOCK_STALE_MS });
    if (!lock) return;
    try {
      await writeState(state, { ...(await readState(state)), lastCheck: 0 });
    } finally {
      await lock.release();
    }
  } catch {}
}

// Brings the clone named in update.json to exactly the commit the last check vouched for, then runs
// that checkout's installer. A refusal prints one line, changes nothing and returns 1; otherwise the
// installer's own exit code is returned.
export async function runInstall({ home, revision, env = process.env, runGit, stderr = process.stderr, files } = {}) {
  const refuse = (why) => { stderr.write(`cache-statusband: ${why}. Nothing was changed.\n`); return 1; };
  const config = home ? await readCodexConfig(home) : null;
  if (!config) return refuse("this install has no usable update.json (it was not installed from a clean git checkout)");
  if (!revision) return refuse("--revision <full commit id> is missing (use the command from the notice)");
  const sha = pendingInstall(config, await readState(codexPaths(home).state));
  if (!sha) return refuse("no verified update is waiting for this install");
  if (revision !== sha) return refuse("the update this notice named is no longer the pending one; start Codex again for a fresh notice");
  // Found before anything is touched, so that a missing PowerShell leaves the clone as it was.
  const pwsh = findOnPath(env, "pwsh", EXE_ENDING, files);
  if (!pwsh) return refuse("PowerShell (pwsh) was not found on PATH");
  const git = runGit ?? gitRunner(config.clone, env, Date.now() + DEADLINE_MS, files);
  let guard;
  try {
    const top = git(["rev-parse", "--show-toplevel"]);
    if (!top.ok || !sameFolder(top.out, config.clone)) return refuse(notTop);
    const filters = filterProblem(git);
    if (filters) return refuse(filters);
    const fetched = fetchMain(git);
    if (fetched.error) return refuse(fetched.error);
    // The pending commit must be in upstream main's own history: that is what the checks vouched for.
    const inMain = git(["merge-base", "--is-ancestor", sha, fetched.ref]).ok;
    git(["update-ref", "-d", fetched.ref]);
    if (!inMain) return refuse(`commit ${sha.slice(0, 7)} is not in upstream main's history`);
    guard = acquireCheckoutGuard(git);
    if (guard.problem) return refuse(guard.problem);
    const result = applyFastForward(git, sha, config.clone);
    if (result === diverged && git(["merge-base", "--is-ancestor", sha, "HEAD"]).ok) {
      // Grok moved the shared clone past the pending commit: not a divergence. Have the next start look again.
      await recheckNextStart(home);
      return refuse(`the checkout is already at a newer commit (${git(["rev-parse", "HEAD"]).out.slice(0, 7)}); the next Codex start will offer it`);
    }
    if (result !== "updated" && result !== "up to date") return refuse(result);
    // Keep the lock while PowerShell loads the verified installer and Codex copies the plugin.
    // The child verifies the token against its own checkout's lock, not against a supplied path.
    const args = ["-NoProfile", "-File", join(config.clone, "codex", "install.ps1"), "-KeepExistingFooter", "-ExpectRevision", sha, "-CodexHome", home, "-CheckoutGuardToken", guard.token];
    if (!config.cliLink) args.push("-SkipCliLink");
    const installer = spawnSync(pwsh, args, { stdio: "inherit", shell: false, env: { ...env, NoDefaultCurrentDirectoryInExePath: "1" } });
    return installer.status ?? 1;
  } finally {
    guard?.release?.();
    git.cleanup?.();
  }
}

async function main() {
  if (["--checkout-state", "--checkout-lock"].includes(process.argv[2])) {
    process.stdout.write(JSON.stringify(checkoutState(process.argv[3], process.argv[2] === "--checkout-lock")));
    return;
  }
  if (process.argv[2] === "--install") {
    const after = (flag) => { const at = process.argv.indexOf(flag); return at > 1 ? process.argv[at + 1] : undefined; };
    process.exit(await runInstall({ home: after("--home"), revision: after("--revision") }));
  }
  const args = new Map();
  for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i], process.argv[i + 1]);
  try {
    setPriority(osConstants.priority.PRIORITY_LOW);
  } catch {}
  // A fetch that hangs must not outlive the deadline; unref'd, so it never holds a finished worker open.
  setTimeout(() => process.exit(1), DEADLINE_MS).unref();
  try {
    await runUpdate({ port: args.get("--port"), home: args.get("--home"), statePath: args.get("--state"), clone: args.get("--clone") });
  } catch {}
  process.exit(0);
}

const entry = () => { try { return pathToFileURL(realpathSync(process.argv[1])).href; } catch { return null; } };
if (process.argv[1] && import.meta.url === entry()) await main();
