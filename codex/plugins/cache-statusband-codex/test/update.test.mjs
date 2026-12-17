import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  API,
  CHECK_INTERVAL_MS,
  REPO_RUNS,
  REQUIRED_CHECKS,
  codexPaths,
  codexUpdateAvailable,
  noticeText,
  runUpdate,
  verifiedTip,
} from "../src/update.mjs";

const TIP = "b".repeat(40);
const INSTALLED = "a".repeat(40);

const run = (name, conclusion = "success", extra = {}) => ({
  id: Math.floor(Math.random() * 1e9),
  name,
  status: conclusion ? "completed" : "in_progress",
  conclusion,
  app: { slug: "github-actions" },
  details_url: `${REPO_RUNS}1/job/2`,
  ...extra,
});
const green = () => REQUIRED_CHECKS.map((name) => run(name));

// A fetch that answers from a url -> { status, body } table; anything else is a 404, and every
// URL asked for is recorded.
function fakeApi(routes) {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(String(url));
    const route = routes[String(url)];
    if (route instanceof Error) throw route;
    if (!route) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify(route.body), { status: route.status ?? 200 });
  };
  return { fetchImpl, seen };
}
const tipRoutes = (checkRuns, extra = {}) => ({
  [`${API}/commits/main`]: { body: { sha: TIP } },
  [`${API}/commits/${TIP}/check-runs?per_page=100`]: { body: { total_count: checkRuns.length, check_runs: checkRuns, ...extra } },
});

test("the updater talks only to the hard-coded upstream API", () => {
  assert.equal(API, "https://api.github.com/repos/EliePoltorak/cache-statusband");
  assert.deepEqual(REQUIRED_CHECKS, ["Claude plugin tests", "Codex and Grok on ubuntu-latest", "Codex and Grok on windows-latest"]);
});

const gateTable = [
  ["all three required checks passed", () => green(), true],
  ["a required check failed", () => [...green().slice(1), run(REQUIRED_CHECKS[0], "failure")], false],
  ["a required check is still running (a pending tip waits for the next daily check)", () => [...green().slice(1), run(REQUIRED_CHECKS[0], null)], false],
  ["a required check was cancelled, skipped or neutral", () => [...green().slice(1), run(REQUIRED_CHECKS[0], "cancelled")], false],
  ["a required name is missing", () => green().slice(1), false],
  ["no checks at all", () => [], false],
  ["an extra failing github-actions check blocks, so a check added later is enforced by old workers", () => [...green(), run("A later check", "failure")], false],
  ["an extra passing github-actions check is fine", () => [...green(), run("A later check")], true],
  ["a failing run from another app does not count", () => [...green(), run("Other", "failure", { app: { slug: "someone-else" } })], true],
  ["a failing run whose details_url is another repo does not count", () => [...green(), run("Other", "failure", { details_url: "https://github.com/someone/else/actions/runs/1/job/2" })], true],
  ["a green run from another repo cannot stand in for a required name", () => [...green().slice(1), run(REQUIRED_CHECKS[0], "success", { details_url: "https://github.com/someone/else/actions/runs/1/job/2" })], false],
  ["a green run from another app cannot stand in for a required name", () => [...green().slice(1), run(REQUIRED_CHECKS[0], "success", { app: { slug: "someone-else" } })], false],
  ["a details_url that only starts like this repo's does not count", () => [...green().slice(1), run(REQUIRED_CHECKS[0], "success", { details_url: `${REPO_RUNS.replace("cache-statusband/", "cache-statusband-evil/")}1` })], false],
  ["the latest run of a name decides: re-run after a failure", () => [...green(), run(REQUIRED_CHECKS[0], "failure", { id: 1 })].map((r, i) => (i === 0 ? { ...r, id: 2 } : r)), true],
  ["the latest run of a name decides: a later failure", () => [...green().map((r) => ({ ...r, id: 1 })), run(REQUIRED_CHECKS[2], "failure", { id: 2 })], false],
];
for (const [title, build, expected] of gateTable) {
  test(`gate: ${title}`, async () => {
    const { fetchImpl } = fakeApi(tipRoutes(build()));
    const result = await verifiedTip(fetchImpl);
    if (expected) assert.deepEqual(result, { sha: TIP });
    else assert.ok(result.reason, "a refusal records why");
  });
}

test("gate: missing or inconsistent totals are not evidence of a full check list; API requests refuse redirects", async () => {
  for (const total_count of [undefined, null, "3", 2]) {
    const { fetchImpl } = fakeApi(tipRoutes(green(), { total_count }));
    const options = [];
    const result = await verifiedTip((url, init) => {
      options.push(init.redirect);
      return fetchImpl(url);
    });
    assert.equal(result.unsure, true);
    assert.deepEqual(options, ["error", "error"]);
  }
});

test("gate: a list cut off at 100 runs is not trusted", async () => {
  const { fetchImpl } = fakeApi(tipRoutes(green(), { total_count: 101 }));
  assert.match((await verifiedTip(fetchImpl)).reason, /more/i);
});

for (const [title, tip] of [["not a sha", "main"], ["a short sha", "abc1234"], ["a missing sha", undefined]]) {
  test(`gate: the head the API reports is ${title}`, async () => {
    const { fetchImpl, seen } = fakeApi({ [`${API}/commits/main`]: { body: { sha: tip } } });
    assert.ok((await verifiedTip(fetchImpl)).reason);
    assert.equal(seen.length, 1, "no check request is made for a bad sha");
  });
}

for (const [title, routes] of [
  ["the API answers an error status", { [`${API}/commits/main`]: { status: 403, body: { message: "rate limit" } } }],
  ["the network fails", { [`${API}/commits/main`]: new TypeError("fetch failed") }],
  ["the check list is an error", { [`${API}/commits/main`]: { body: { sha: TIP } }, [`${API}/commits/${TIP}/check-runs?per_page=100`]: { status: 500, body: {} } }],
  ["the check list has the wrong shape", { [`${API}/commits/main`]: { body: { sha: TIP } }, [`${API}/commits/${TIP}/check-runs?per_page=100`]: { body: { check_runs: "no" } } }],
]) {
  test(`gate: ${title}`, async () => {
    const { fetchImpl } = fakeApi(routes);
    assert.ok((await verifiedTip(fetchImpl)).reason);
  });
}

test("gate: every request goes to the hard-coded API and uses the documented endpoints", async () => {
  const { fetchImpl, seen } = fakeApi(tipRoutes(green()));
  await verifiedTip(fetchImpl);
  assert.deepEqual(seen, [`${API}/commits/main`, `${API}/commits/${TIP}/check-runs?per_page=100`]);
});

const compareTable = [
  ["ahead with a changed file under codex/", { status: "ahead", files: [{ filename: "README.md" }, { filename: "codex/install.ps1" }] }, true],
  ["ahead with no change under codex/", { status: "ahead", files: [{ filename: "grok/statusline.mjs" }, { filename: "codexx/a" }] }, false],
  ["behind", { status: "behind", files: [{ filename: "codex/a" }] }, false],
  ["diverged", { status: "diverged", files: [{ filename: "codex/a" }] }, false],
  ["identical", { status: "identical", files: [] }, false],
  ["ahead with no file list", { status: "ahead" }, false],
];
for (const [title, body, expected] of compareTable) {
  test(`compare: ${title}`, async () => {
    const { fetchImpl, seen } = fakeApi({ [`${API}/compare/${INSTALLED}...${TIP}`]: { body } });
    assert.equal(await codexUpdateAvailable(INSTALLED, TIP, fetchImpl), expected);
    assert.deepEqual(seen, [`${API}/compare/${INSTALLED}...${TIP}`]);
  });
}
test("compare: a 404 (an unknown installed commit) is no update", async () => {
  const { fetchImpl } = fakeApi({});
  assert.equal(await codexUpdateAvailable(INSTALLED, TIP, fetchImpl), false);
});
test("compare: a network error is no update", async () => {
  const { fetchImpl } = fakeApi({ [`${API}/compare/${INSTALLED}...${TIP}`]: new TypeError("fetch failed") });
  assert.equal(await codexUpdateAvailable(INSTALLED, TIP, fetchImpl), false);
});

test("the notice names the commit and quotes its paths as PowerShell single-quoted literals", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const script = fileURLToPath(new URL("../src/update.mjs", import.meta.url));
  assert.equal(
    noticeText({ sha, codexHome: "C:\\Users\\a b\\it's\\.codex" }),
    `cache-statusband: version 0123456 passed its checks. Re-review hooks in /hooks after installing if prompted. Install in PowerShell:\nnode '${script.replaceAll("'", "''")}' --install --revision ${sha} --home 'C:\\Users\\a b\\it''s\\.codex'`,
  );
  assert.ok(script.endsWith(`${process.platform === "win32" ? "\\" : "/"}src${process.platform === "win32" ? "\\" : "/"}update.mjs`), script);
});

test("the notice omits a command when the home would break up or reorder the displayed line", () => {
  for (const control of ["\n", "\u202e", "\u2028"]) {
    assert.equal(noticeText({ sha: TIP, codexHome: `a${control}b` }), null);
  }
});

test("the notice doubles every character PowerShell reads as a single quote (U+2018 U+2019 U+201A U+201B and ')", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const home = "C:\\a\u2018b\u2019c\u201Ad\u201Be'f";
  const doubled = "C:\\a\u2018\u2018b\u2019\u2019c\u201A\u201Ad\u201B\u201Be''f";
  assert.ok(noticeText({ sha, codexHome: home }).endsWith(`--home '${doubled}'`));
});

// ---- runUpdate: the throttle, the lock and what is recorded (Codex mode: no git at all) ----

async function codexWorld(t, { installed = INSTALLED, state } = {}) {
  const home = await mkdtemp(join(tmpdir(), "csb-update-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const paths = codexPaths(home);
  await mkdir(join(home, "cache-statusband-codex"));
  await writeFile(paths.config, JSON.stringify({ version: 1, clone: join(home, "clone"), installed, cliLink: true }));
  if (state) await writeFile(paths.state, JSON.stringify(state));
  return { home, paths, read: async () => JSON.parse(await readFile(paths.state, "utf8")) };
}
const compareRoute = (body) => ({ [`${API}/compare/${INSTALLED}...${TIP}`]: { body } });
const goodRoutes = () => ({ ...tipRoutes(green()), ...compareRoute({ status: "ahead", files: [{ filename: "codex/a" }] }) });

test("a due check records the verified commit and the pending install", async (t) => {
  const world = await codexWorld(t);
  const { fetchImpl, seen } = fakeApi(goodRoutes());
  await runUpdate({ port: "codex", home: world.home, fetchImpl, now: 1_000_000 });
  assert.equal(seen.length, 3, "at most three requests a day");
  assert.deepEqual(await world.read(), { version: 1, lastCheck: 1_000_000, installed: INSTALLED, verified: TIP, pendingInstall: TIP, result: "update available" });
});

test("a passing tip that is not ahead in codex/ is verified but not pending", async (t) => {
  const world = await codexWorld(t);
  const { fetchImpl } = fakeApi({ ...tipRoutes(green()), ...compareRoute({ status: "ahead", files: [{ filename: "grok/a" }] }) });
  await runUpdate({ port: "codex", home: world.home, fetchImpl, now: 5 });
  const state = await world.read();
  assert.equal(state.verified, TIP);
  assert.equal(state.pendingInstall, null);
});

test("a red tip records no pending install and no compare request is made", async (t) => {
  const world = await codexWorld(t, { state: { version: 1, lastCheck: 0, installed: INSTALLED, verified: null, pendingInstall: TIP, result: "update available" } });
  const { fetchImpl, seen } = fakeApi(tipRoutes([...green().slice(1), run(REQUIRED_CHECKS[0], "failure")]));
  await runUpdate({ port: "codex", home: world.home, fetchImpl, now: CHECK_INTERVAL_MS + 10 });
  const state = await world.read();
  assert.equal(state.pendingInstall, null);
  assert.equal(state.verified, null);
  assert.match(state.result, /\S/);
  assert.equal(seen.length, 2);
});

test("an unreachable API keeps what was known and still moves the daily check", async (t) => {
  const world = await codexWorld(t, { state: { version: 1, lastCheck: 0, installed: INSTALLED, verified: TIP, pendingInstall: TIP, result: "update available" } });
  const { fetchImpl } = fakeApi({ [`${API}/commits/main`]: new TypeError("fetch failed") });
  await runUpdate({ port: "codex", home: world.home, fetchImpl, now: CHECK_INTERVAL_MS + 10 });
  const state = await world.read();
  assert.equal(state.lastCheck, CHECK_INTERVAL_MS + 10);
  assert.equal(state.pendingInstall, TIP);
  assert.notEqual(state.result, "update available");
});

test("lastCheck is written before any network step", async (t) => {
  const world = await codexWorld(t);
  let atFirstRequest;
  const fetchImpl = async () => {
    atFirstRequest ??= JSON.parse(await readFile(world.paths.state, "utf8"));
    throw new TypeError("fetch failed");
  };
  await runUpdate({ port: "codex", home: world.home, fetchImpl, now: 777 });
  assert.equal(atFirstRequest.lastCheck, 777);
});

test("throttle: a check under 24 hours old makes no request", async (t) => {
  const world = await codexWorld(t, { state: { version: 1, lastCheck: 1_000, installed: INSTALLED, verified: null, pendingInstall: null, result: "x" } });
  const { fetchImpl, seen } = fakeApi(goodRoutes());
  assert.equal(await runUpdate({ port: "codex", home: world.home, fetchImpl, now: 1_000 + CHECK_INTERVAL_MS - 1 }), null);
  assert.equal(seen.length, 0);
  await runUpdate({ port: "codex", home: world.home, fetchImpl, now: 1_000 + CHECK_INTERVAL_MS });
  assert.equal(seen.length, 3);
});

test("throttle: a corrupt or future-dated state counts as due", async (t) => {
  for (const text of ["not json", JSON.stringify({ version: 1, lastCheck: 9e15 }), JSON.stringify({ lastCheck: "yesterday" })]) {
    const world = await codexWorld(t);
    await writeFile(world.paths.state, text);
    const { fetchImpl, seen } = fakeApi(goodRoutes());
    await runUpdate({ port: "codex", home: world.home, fetchImpl, now: 1_000 });
    assert.equal(seen.length, 3, text);
  }
});

test("lock: a second worker started while one holds the lock makes no request, and the first run releases it", async (t) => {
  const world = await codexWorld(t);
  const { fetchImpl, seen } = fakeApi(goodRoutes());
  await writeFile(`${world.paths.state}.lock`, "someone else");
  assert.equal(await runUpdate({ port: "codex", home: world.home, fetchImpl, now: Date.now() }), null);
  assert.equal(seen.length, 0);
  await rm(`${world.paths.state}.lock`);
  await runUpdate({ port: "codex", home: world.home, fetchImpl, now: 10 });
  await assert.rejects(readFile(`${world.paths.state}.lock`), { code: "ENOENT" });
});

test("lock: a worker that holds the lock keeps a second one out while its request is in flight; the second then finds a fresh check", async (t) => {
  const world = await codexWorld(t);
  const { fetchImpl, seen } = fakeApi(goodRoutes());
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  let started;
  const inFlight = new Promise((resolve) => { started = resolve; });
  const first = runUpdate({ port: "codex", home: world.home, fetchImpl: async (url) => { started(); await gate; return fetchImpl(url); }, now: 50_000 });
  await inFlight;
  assert.equal(await runUpdate({ port: "codex", home: world.home, fetchImpl, now: 50_001 }), null);
  open();
  await first;
  // The state is re-read under the lock, so a worker that was started on a stale reading stops.
  assert.equal(await runUpdate({ port: "codex", home: world.home, fetchImpl, now: 50_002 }), null);
  assert.equal(seen.length, 3);
});

test("an update.json that is missing, wrong or unsafe means no check at all", async (t) => {
  const bad = [
    "{",
    JSON.stringify({ version: 2, clone: "C:\\x", installed: INSTALLED, cliLink: true }),
    JSON.stringify({ version: 1, clone: "relative\\clone", installed: INSTALLED, cliLink: true }),
    JSON.stringify({ version: 1, clone: "C:\\x\nthen a second line", installed: INSTALLED, cliLink: true }),
    JSON.stringify({ version: 1, clone: "C:\\x", installed: "main", cliLink: true }),
    JSON.stringify({ version: 1, clone: "C:\\x", installed: INSTALLED, cliLink: "yes" }),
  ];
  for (const text of bad) {
    const world = await codexWorld(t);
    await writeFile(world.paths.config, text);
    const { fetchImpl, seen } = fakeApi(goodRoutes());
    assert.equal(await runUpdate({ port: "codex", home: world.home, fetchImpl, now: 1 }), null, text);
    assert.equal(seen.length, 0, text);
  }
  const { fetchImpl, seen } = fakeApi(goodRoutes());
  assert.equal(await runUpdate({ port: "codex", home: join(tmpdir(), "csb-no-such-home-xyz"), fetchImpl, now: 1 }), null);
  assert.equal(seen.length, 0);
});

test("the Codex side runs no git: its path never asks for a git runner", async (t) => {
  const world = await codexWorld(t);
  const { fetchImpl } = fakeApi(goodRoutes());
  let asked = 0;
  await runUpdate({ port: "codex", home: world.home, fetchImpl, now: 1, runGit: () => { asked += 1; throw new Error("no git on the Codex side"); } });
  assert.equal(asked, 0);
  assert.equal((await world.read()).pendingInstall, TIP);
});

test("the state is staged under a random exclusive name: a file or link at the old predictable name is left alone", async (t) => {
  const world = await codexWorld(t);
  const target = join(world.home, "victim.txt");
  await writeFile(target, "keep me");
  const old = `${world.paths.state}.${process.pid}.tmp`;
  try {
    await symlink(target, old);
  } catch (error) {
    // symlinks need a privilege some Windows shells lack; a plain file at the same name still proves the point
    t.diagnostic(`symlink not created (${error.code}); using a plain file`);
    await writeFile(old, "planted");
  }
  const { fetchImpl } = fakeApi(goodRoutes());
  await runUpdate({ port: "codex", home: world.home, fetchImpl, now: 1_000_000 });
  assert.equal((await world.read()).pendingInstall, TIP);
  assert.equal(await readFile(target, "utf8"), "keep me");
  assert.ok((await readdir(join(world.home, "cache-statusband-codex"))).includes(`update-state.json.${process.pid}.tmp`));
  assert.deepEqual((await readdir(join(world.home, "cache-statusband-codex"))).filter((name) => name.endsWith(".tmp") && name !== `update-state.json.${process.pid}.tmp`), []);
});

test("every REQUIRED_CHECKS name is produced by a job name in .github/workflows/test.yml", async () => {
  const yml = await readFile(fileURLToPath(new URL("../../../../.github/workflows/test.yml", import.meta.url)), "utf8");
  const produced = [];
  for (const job of yml.split(/^  (?=\w[\w-]*:\s*$)/m).slice(1)) {
    const name = /^    name:\s*(.+?)\s*$/m.exec(job)?.[1];
    if (!name) continue;
    // Only the simple `os: [a, b]` matrix this workflow uses; a new axis fails the test rather than slipping by.
    const values = /^        os:\s*\[(.+)\]\s*$/m.exec(job)?.[1].split(",").map((value) => value.trim());
    if (name.includes("${{ matrix.os }}")) produced.push(...values.map((value) => name.replace("${{ matrix.os }}", value)));
    else produced.push(name);
  }
  for (const required of REQUIRED_CHECKS) assert.ok(produced.includes(required), `${required} is not produced by any job (have: ${produced.join("; ")})`);
});

