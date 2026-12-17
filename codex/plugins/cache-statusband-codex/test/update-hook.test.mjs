import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { handleSessionStart } from "../hooks/session-start.mjs";
import { API, CHECK_INTERVAL_MS, REPO_RUNS, REQUIRED_CHECKS, codexPaths, noticeText } from "../src/update.mjs";

// No test here may reach the real API: the hook process gets the fetch preload below, and the
// in-process tests inject a spawner.
const here = dirname(fileURLToPath(import.meta.url));
const hook = join(here, "..", "hooks", "session-start.mjs");
const preload = pathToFileURL(join(here, "..", "fixtures", "fetch-preload.mjs")).href;
const INSTALLED = "a".repeat(40);
const TIP = "b".repeat(40);
const CLONE = process.platform === "win32" ? "C:\\Dev\\it's a clone" : "/Dev/it's a clone";

async function world(t, { config = {}, state } = {}) {
  const home = await mkdtemp(join(tmpdir(), "csb-hook-update-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const paths = codexPaths(home);
  await mkdir(join(home, "cache-statusband-codex"));
  await writeFile(paths.config, JSON.stringify({ version: 1, clone: CLONE, installed: INSTALLED, cliLink: true, ...config }));
  if (state) await writeFile(paths.state, JSON.stringify({ version: 1, installed: INSTALLED, ...state }));
  return { home, paths };
}
const quiet = { identityGetter: async () => null, usageGetter: async () => ({ availableCount: null }) };
const start = (home, extra = {}) => handleSessionStart({ source: "startup", session_id: "s" }, { ...quiet, codexHome: home, now: 10 * CHECK_INTERVAL_MS, ...extra });

test("a due check spawns the worker once and the output is unchanged", async (t) => {
  const { home } = await world(t);
  const spawned = [];
  assert.deepEqual(await start(home, { updateSpawner: (options) => spawned.push(options) }), {});
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].home, home);
});

test("no worker when the state is fresh, update.json is missing or wrong, or the source is not a start", async (t) => {
  const fresh = await world(t, { state: { lastCheck: 10 * CHECK_INTERVAL_MS - 1000, pendingInstall: null } });
  const missing = await world(t);
  await rm(missing.paths.config);
  const wrong = await world(t, { config: { version: 3 } });
  const spawned = [];
  const updateSpawner = (options) => spawned.push(options);
  for (const { home } of [fresh, missing, wrong]) await start(home, { updateSpawner });
  await handleSessionStart({ source: "compact" }, { ...quiet, codexHome: fresh.home, updateSpawner });
  assert.equal(spawned.length, 0);
});

test("a state older than a day, corrupt, or dated in the future is due", async (t) => {
  const spawned = [];
  const updateSpawner = (options) => spawned.push(options);
  for (const text of [{ lastCheck: 0 }, { lastCheck: 10 * CHECK_INTERVAL_MS + 1e9 }, { lastCheck: "x" }]) {
    const { home } = await world(t, { state: text });
    await start(home, { updateSpawner });
  }
  const corrupt = await world(t);
  await writeFile(corrupt.paths.state, "{");
  await start(corrupt.home, { updateSpawner });
  assert.equal(spawned.length, 4);
});

test("the opt-out CACHE_STATUSBAND_AUTO_UPDATE=0 stops the spawn (and any other value does not)", async (t) => {
  const { home } = await world(t);
  const spawned = [];
  const previous = process.env.CACHE_STATUSBAND_AUTO_UPDATE;
  try {
    process.env.CACHE_STATUSBAND_AUTO_UPDATE = "0";
    await start(home, { updateSpawner: (options) => spawned.push(options) });
    assert.equal(spawned.length, 0);
    // opted out means no notice either, even for a check made earlier
    await writeFile(codexPaths(home).state, JSON.stringify({ version: 1, installed: INSTALLED, lastCheck: 10 * CHECK_INTERVAL_MS, verified: TIP, pendingInstall: TIP, result: "update available" }));
    assert.deepEqual(await start(home, { updateSpawner: (options) => spawned.push(options) }), {});
    await rm(codexPaths(home).state);
    process.env.CACHE_STATUSBAND_AUTO_UPDATE = "1";
    await start(home, { updateSpawner: (options) => spawned.push(options) });
    assert.equal(spawned.length, 1);
  } finally {
    if (previous === undefined) delete process.env.CACHE_STATUSBAND_AUTO_UPDATE; else process.env.CACHE_STATUSBAND_AUTO_UPDATE = previous;
  }
});

test("a spawner that throws or never returns cannot hold the hook past its deadline or break its output", async (t) => {
  const { home } = await world(t);
  assert.deepEqual(await start(home, { updateSpawner: () => { throw new Error("no spawn"); } }), {});
  const started = Date.now();
  assert.deepEqual(await start(home, { deadlineMs: 800, updateSpawner: () => new Promise(() => {}) }), {});
  assert.ok(Date.now() - started < 1_500);
});

const pending = { lastCheck: 10 * CHECK_INTERVAL_MS - 1000, verified: TIP, pendingInstall: TIP, result: "update available" };

test("a pending install adds the notice to the existing message, after it", async (t) => {
  const { home } = await world(t, { state: pending });
  const out = await handleSessionStart({ source: "startup", session_id: "s" }, {
    codexHome: home,
    now: 10 * CHECK_INTERVAL_MS,
    identityGetter: async () => ({ key: "account:p@example.invalid", label: "p@example.invalid", unavailable: false }),
    usageGetter: async () => ({ availableCount: null }),
    updateSpawner: () => assert.fail("fresh state must not spawn"),
  });
  const notice = noticeText({ sha: TIP, codexHome: home });
  assert.equal(out.systemMessage, `Account: p@example.invalid. ${notice}`);
});

test("the notice no longer names the clone or -SkipCliLink: --install takes both from update.json", async (t) => {
  const { home } = await world(t, { config: { cliLink: false }, state: pending });
  const out = await start(home, { updateSpawner: () => {} });
  assert.equal(out.systemMessage, noticeText({ sha: TIP, codexHome: home }));
  assert.doesNotMatch(out.systemMessage, /SkipCliLink|git -C|pull/);
});

test("no notice for stale, malformed, unverified or already-installed state", async (t) => {
  for (const [config, state] of [
    [{ installed: TIP }, pending],
    [{}, { ...pending, installed: "c".repeat(40) }],
    [{}, { ...pending, pendingInstall: null }],
    [{}, { ...pending, verified: null }],
    [{}, { ...pending, version: 2 }],
    [{}, { ...pending, verified: "b".repeat(39) + "c" }],
    [{}, { ...pending, pendingInstall: "main" }],
  ]) {
    const { home } = await world(t, { config, state });
    assert.deepEqual(await start(home, { updateSpawner: () => {} }), {}, JSON.stringify([config, state]));
  }
});

test("no notice when the recorded clone path holds a control character", async (t) => {
  const { home } = await world(t, { config: { clone: `${CLONE}\nrun this` }, state: pending });
  assert.deepEqual(await start(home, { updateSpawner: () => {} }), {});
});

// ---- the Codex journey through the real hook process (Codex's stdin; the API through the preload) ----

const run = (id, name = REQUIRED_CHECKS[0]) => ({ id, name, status: "completed", conclusion: "success", app: { slug: "github-actions" }, details_url: `${REPO_RUNS}${id}/job/1` });
function routes(compareBody) {
  const checks = REQUIRED_CHECKS.map((name, i) => run(i + 1, name));
  return {
    [`${API}/commits/main`]: { body: { sha: TIP } },
    [`${API}/commits/${TIP}/check-runs?per_page=100`]: { body: { total_count: 3, check_runs: checks } },
    [`${API}/compare/${INSTALLED}...${TIP}`]: { body: compareBody },
  };
}
function runHook(home, fixturePath, logPath, extraEnv = {}) {
  const env = {
    ...process.env,
    CODEX_HOME: home,
    // A Codex that cannot be started: the usage read fails at once, so only the update part is under test.
    CODEX_BIN: join(home, process.platform === "win32" ? "no-codex.exe" : "no-codex"),
    NODE_OPTIONS: `--import ${preload}`,
    CSB_FETCH_FIXTURE: fixturePath,
    CSB_FETCH_LOG: logPath,
  };
  delete env.CACHE_STATUSBAND_AUTO_UPDATE;
  Object.assign(env, extraEnv);
  const child = execFile(process.execPath, [hook], { env, timeout: 20_000 });
  let stdout = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stdin.end(JSON.stringify({ hook_event_name: "SessionStart", source: "startup", session_id: "journey", cwd: home, model: "gpt-x", transcript_path: null }));
  const started = Date.now();
  return new Promise((resolve) => child.once("exit", (code) => resolve({ code, stdout, ms: Date.now() - started })));
}
async function waitFor(check, what, ms = 15_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
const readState = (paths) => readFile(paths.state, "utf8").then((text) => JSON.parse(text), () => null);

test("journey: the first session start answers as before and the worker records a pending install; the next one shows the notice; once installed there is none", async (t) => {
  const { home, paths } = await world(t);
  const fixture = join(home, "routes.json");
  const log = join(home, "fetch.log");
  await writeFile(fixture, JSON.stringify(routes({ status: "ahead", files: [{ filename: "codex/plugins/x" }] })));

  const first = await runHook(home, fixture, log);
  assert.equal(first.code, 0);
  assert.equal(first.stdout, "{}\n");
  assert.ok(first.ms < 12_000);
  const state = await waitFor(async () => { const s = await readState(paths); return s?.result && s.result !== "started" ? s : null; }, "the worker's result");
  assert.equal(state.pendingInstall, TIP);
  assert.equal(state.verified, TIP);
  const asked = (await readFile(log, "utf8")).trim().split("\n");
  assert.deepEqual(asked, [`${API}/commits/main`, `${API}/commits/${TIP}/check-runs?per_page=100`, `${API}/compare/${INSTALLED}...${TIP}`]);

  const second = await runHook(home, fixture, log);
  assert.equal(JSON.parse(second.stdout).systemMessage, noticeText({ sha: TIP, codexHome: home }));
  // Within the day: no new worker, so no further request. Nothing to poll for: one short wait (no more than 500 ms).
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal((await readFile(log, "utf8")).trim().split("\n").length, 3);

  // What the installer does for the commit named in the notice: it records that commit as installed.
  await writeFile(paths.config, JSON.stringify({ version: 1, clone: CLONE, installed: TIP, cliLink: true }));
  assert.equal((await runHook(home, fixture, log)).stdout, "{}\n");
});

test("journey: the opt-out in the hook's own environment starts no worker", async (t) => {
  const { home, paths } = await world(t);
  const fixture = join(home, "routes.json");
  await writeFile(fixture, JSON.stringify(routes({ status: "ahead", files: [{ filename: "codex/a" }] })));
  const result = await runHook(home, fixture, join(home, "fetch.log"), { CACHE_STATUSBAND_AUTO_UPDATE: "0" });
  assert.equal(result.stdout, "{}\n");
  // No worker is started, so there is nothing to poll for: one short wait (no more than 500 ms).
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(await readState(paths), null);
});

test("journey: an API that never answers cannot delay the hook, and the worker alone is left waiting", async (t) => {
  const { home, paths } = await world(t);
  const fixture = join(home, "routes.json");
  await writeFile(fixture, JSON.stringify({ [`${API}/commits/main`]: { body: { sha: TIP }, delayMs: 3_000 } }));
  const result = await runHook(home, fixture, join(home, "fetch.log"));
  assert.equal(result.stdout, "{}\n");
  assert.ok(result.ms < 12_000, `the hook took ${result.ms}ms`);
  // No worker may outlive the test (it would hold files in the folder that is removed next): wait for its result and for it to let go of its lock.
  await waitFor(async () => { const s = await readState(paths); return s?.result && s.result !== "started" && !existsSync(`${paths.state}.lock`); }, "the worker to finish");
});
