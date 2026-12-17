import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { codexPaths, runInstall } from "../src/update.mjs";

// `update.mjs --install` against a local bare repo standing in for upstream (reached through
// url.<local>.insteadOf in a temp GIT_CONFIG_GLOBAL) and a stub codex/install.ps1 that records how it
// was started. Nothing here reaches the real upstream, the network or a real Codex home.
const script = fileURLToPath(new URL("../src/update.mjs", import.meta.url));
const pwshOnPath = String(process.env.PATH ?? process.env.Path ?? "").split(delimiter).some((folder) => existsSync(join(folder, process.platform === "win32" ? "pwsh.exe" : "pwsh")));

const stubInstaller = `if ($env:CSB_COMPETITOR) {
  & $env:CSB_NODE $env:CSB_COMPETITOR $env:CSB_CLONE $env:CSB_COMPETITOR_STATE $env:CSB_NEXT_SHA
  if ($LASTEXITCODE -ne 0) { exit 99 }
}
$record = @{ args = @($args); head = (git -C $PSScriptRoot rev-parse HEAD) } | ConvertTo-Json -Compress
Set-Content -LiteralPath $env:CSB_RECORD -Value $record
exit ([int]$env:CSB_EXIT)
`;

async function world(t, { cliLink = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), "csb-install-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, "gitconfig");
  const up = join(root, "up.git");
  await writeFile(config, `[url "${pathToFileURL(up).href}"]\n\tinsteadOf = https://github.com/EliePoltorak/cache-statusband.git\n`);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", CSB_RECORD: join(root, "record.json"), CSB_EXIT: "0", CSB_COMPETITOR: "" };
  const git = (cwd, ...args) => {
    const run = spawnSync("git", args, { cwd, encoding: "utf8", env });
    assert.equal(run.status, 0, `git ${args.join(" ")}: ${run.stderr}`);
    return run.stdout.trim();
  };
  const work = join(root, "work");
  const clone = join(root, "a clone");
  const home = join(root, "codex home");
  await mkdir(work);
  git(root, "init", "--bare", "-b", "main", up);
  git(work, "init", "-b", "main");
  const commit = async (file, text) => {
    await mkdir(dirname(join(work, file)), { recursive: true });
    await writeFile(join(work, file), text);
    git(work, "add", ".");
    git(work, "commit", "-m", file);
    return git(work, "rev-parse", "HEAD");
  };
  const first = await commit("codex/install.ps1", stubInstaller);
  git(work, "push", up, "main");
  git(root, "clone", up, clone);
  const pending = await commit("pending.txt", "the commit that passed its checks");
  const tip = await commit("newer.txt", "upstream main moved on after it");
  git(work, "push", up, "main");
  await mkdir(join(home, "cache-statusband-codex"), { recursive: true });
  const paths = codexPaths(home);
  let named = pending;
  const setup = async ({ pendingInstall = pending, installed = first, state = true } = {}) => {
    named = pendingInstall ?? pending;
    await writeFile(paths.config, JSON.stringify({ version: 1, clone, installed: first, cliLink }));
    if (state) await writeFile(paths.state, JSON.stringify({ version: 1, installed, lastCheck: 1, verified: pendingInstall, pendingInstall, result: "update available" }));
  };
  await setup();
  // The notice's command names the pending commit; a null revision leaves --revision out.
  const install = (extra = {}, revision = named) => new Promise((resolve) => {
    execFile(process.execPath, [script, "--install", ...(revision ? ["--revision", revision] : []), "--home", home], { env: { ...env, ...extra } }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
  return { root, up, work, clone, home, git, env, first, pending, tip, commit, setup, install, record: () => readFile(env.CSB_RECORD, "utf8").then(JSON.parse, () => null), head: () => git(clone, "rev-parse", "HEAD") };
}

const needsPwsh = { skip: pwshOnPath ? false : "pwsh is not on PATH here (the CI jobs have it)" };

test("--install fast-forwards the clone to exactly the pending commit (not upstream's newer tip), then starts that checkout's installer with the right arguments", needsPwsh, async (t) => {
  const w = await world(t);
  const result = await w.install({ CSB_EXIT: "7" });
  assert.equal(result.code, 7, "the installer's exit code is the command's");
  assert.equal(w.head(), w.pending);
  assert.notEqual(w.pending, w.tip);
  const record = await w.record();
  assert.equal(record.head, w.pending, "the installer started only after the clone was at the pending commit");
  assert.deepEqual(record.args.slice(0, -1), ["-KeepExistingFooter", "-ExpectRevision", w.pending, "-CodexHome", w.home, "-CheckoutGuardToken"]);
  assert.match(record.args.at(-1), /^[0-9a-f-]{36}$/);
  assert.equal(existsSync(join(w.clone, ".git", "cache-statusband-checkout.lock")), false);
  assert.equal(w.git(w.clone, "for-each-ref", "refs/cache-statusband"), "", "the private ref is deleted");
});

test("--install passes -SkipCliLink when update.json says cliLink is false", needsPwsh, async (t) => {
  const w = await world(t, { cliLink: false });
  assert.equal((await w.install()).code, 0);
  assert.equal((await w.record()).args.at(-1), "-SkipCliLink");
});

test("a Grok worker cannot advance the shared clone during the pinned installer process, but can afterward", needsPwsh, async (t) => {
  const w = await world(t);
  // Start the same production worker while the inert installer has control. It verifies and fetches
  // the newer upstream main using the local fixture, then must stop, not change HEAD out from under us.
  const worker = join(w.root, "competitor.mjs");
  const busyState = join(w.root, "busy.json");
  const laterState = join(w.root, "later.json");
  await writeFile(worker, `
    import { API, REPO_RUNS, REQUIRED_CHECKS, runUpdate } from ${JSON.stringify(pathToFileURL(script).href)};
    const [clone, statePath, sha] = process.argv.slice(2);
    const runs = REQUIRED_CHECKS.map((name, id) => ({
      name, id, app: { slug: "github-actions" }, details_url: REPO_RUNS + id,
      status: "completed", conclusion: "success",
    }));
    const fetchImpl = async (url) => new Response(JSON.stringify(url === API + "/commits/main"
      ? { sha } : { total_count: runs.length, check_runs: runs }));
    if (!await runUpdate({ port: "grok", clone, statePath, fetchImpl })) process.exitCode = 1;
  `);
  const result = await w.install({
    CSB_NODE: process.execPath, CSB_COMPETITOR: worker, CSB_COMPETITOR_STATE: busyState,
    CSB_CLONE: w.clone, CSB_NEXT_SHA: w.tip,
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(w.head(), w.pending);
  assert.equal((await w.record()).head, w.pending);
  const competing = JSON.parse(await readFile(busyState, "utf8"));
  assert.equal(competing.verified, w.tip);
  assert.match(competing.result, /checkout is busy/);
  const later = spawnSync(process.execPath, [worker, w.clone, laterState, w.tip], { env: w.env, encoding: "utf8" });
  assert.equal(later.status, 0, later.stderr);
  assert.equal(JSON.parse(await readFile(laterState, "utf8")).result, "updated");
  assert.equal(w.head(), w.tip);
});

test("--install when the clone is already at the pending commit just starts the installer", needsPwsh, async (t) => {
  const w = await world(t);
  w.git(w.clone, "fetch", "origin", "main");
  w.git(w.clone, "merge", "--ff-only", w.pending);
  assert.equal((await w.install()).code, 0);
  assert.equal(w.head(), w.pending);
  assert.equal((await w.record()).head, w.pending);
});

test("--install is not affected by a replace ref for the pending commit: HEAD and the files are the real commit's", needsPwsh, async (t) => {
  const w = await world(t);
  w.git(w.clone, "fetch", "origin", "main");
  w.git(w.clone, "checkout", "-q", "-b", "fake");
  await writeFile(join(w.clone, "pending.txt"), "replaced content");
  w.git(w.clone, "add", ".");
  w.git(w.clone, "commit", "-m", "fake");
  const fake = w.git(w.clone, "rev-parse", "HEAD");
  w.git(w.clone, "checkout", "-q", "main");
  w.git(w.clone, "replace", w.pending, fake);
  assert.equal((await w.install()).code, 0);
  assert.equal(w.head(), w.pending);
  assert.equal(await readFile(join(w.clone, "pending.txt"), "utf8"), "the commit that passed its checks");
});

test("--install still updates when the user's global git config and global attributes name a filter: the filter does not run", needsPwsh, async (t) => {
  const w = await world(t);
  const attributes = join(w.root, "global-attributes");
  await writeFile(attributes, "pending.txt filter=x\n");
  await appendFile(w.env.GIT_CONFIG_GLOBAL, `[filter "x"]\n\tsmudge = echo FILTERED\n[core]\n\tattributesFile = ${attributes.replaceAll("\\", "/")}\n`);
  assert.equal((await w.install()).code, 0);
  assert.equal(w.head(), w.pending);
  assert.equal(await readFile(join(w.clone, "pending.txt"), "utf8"), "the commit that passed its checks");
});

test("--install still fast-forwards when the clone's config turns on merge.verifySignatures with a gpg program: that program never runs", needsPwsh, async (t) => {
  const w = await world(t);
  // A commit carrying a (fake) signature header, so that git would call the gpg program to check it.
  const plain = await w.commit("signed.txt", "signed");
  const raw = w.git(w.work, "cat-file", "commit", plain).replace(/^(committer .*)$/m, "$1\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n AAAA\n -----END PGP SIGNATURE-----");
  const signed = spawnSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], { cwd: w.work, input: `${raw}\n`, encoding: "utf8", env: w.env }).stdout.trim();
  w.git(w.work, "update-ref", "refs/heads/main", signed);
  w.git(w.work, "push", w.up, "main");
  await w.setup({ pendingInstall: signed });
  const marker = join(w.root, "gpg-ran");
  const gpg = join(w.root, "fake-gpg.sh");
  await writeFile(gpg, '#!/bin/sh\necho ran > "$CSB_MARKER"\nexit 1\n', { mode: 0o755 });
  w.git(w.clone, "config", "--local", "merge.verifySignatures", "true");
  w.git(w.clone, "config", "--local", "gpg.program", gpg.replaceAll("\\", "/"));
  assert.equal((await w.install({ CSB_MARKER: marker })).code, 0);
  assert.equal(w.head(), signed);
  assert.equal(existsSync(marker), false, "the gpg program was never started");
});

test("--install refuses an ext:: transport that the clone's own url.insteadOf points the pinned URL at, even with protocol.ext.allow=always: nothing runs", needsPwsh, async (t) => {
  const w = await world(t);
  const marker = join(w.root, "ext-ran");
  const script = join(w.root, "ext.sh");
  await writeFile(script, '#!/bin/sh\necho ran > "$CSB_MARKER"\nexit 1\n', { mode: 0o755 });
  const empty = join(w.root, "empty-gitconfig");
  await writeFile(empty, "");
  w.git(w.clone, "config", "--local", "protocol.ext.allow", "always");
  w.git(w.clone, "config", "--local", `url.ext::sh ${script.replaceAll("\\", "/")}.insteadOf`, "https://github.com/EliePoltorak/cache-statusband.git");
  const before = w.head();
  const result = await w.install({ GIT_CONFIG_GLOBAL: empty, CSB_MARKER: marker });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Nothing was changed\.\n$/);
  assert.equal(existsSync(marker), false, "the ext:: command never ran");
  assert.equal(w.head(), before);
  assert.equal(await w.record(), null, "the installer was never started");
});

test("installer probe ignores inherited repository paths, disables fsmonitor and refuses filters before status", async (t) => {
  const w = await world(t);
  const marker = join(w.root, "monitor-ran");
  const monitor = join(w.root, "monitor.sh");
  await writeFile(monitor, '#!/bin/sh\necho ran > "$CSB_MARKER"\nexit 1\n', { mode: 0o755 });
  w.git(w.clone, "config", "--local", "core.fsmonitor", monitor.replaceAll("\\", "/"));
  const probe = () => {
    const result = spawnSync(process.execPath, [script, "--checkout-state", w.clone], {
      encoding: "utf8", env: { ...w.env, CSB_MARKER: marker, GIT_DIR: join(w.work, ".git"), GIT_WORK_TREE: w.work },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(marker), false, "the monitor never ran");
    return JSON.parse(result.stdout);
  };
  assert.deepEqual(probe(), { head: w.first });
  await appendFile(w.env.GIT_CONFIG_GLOBAL, '[filter "marker"]\n\tclean = echo ran > "$CSB_MARKER"\n');
  await writeFile(join(w.clone, ".git", "info", "attributes"), "*.ps1 filter=marker\n");
  await appendFile(join(w.clone, "codex", "install.ps1"), "\n# edit\n");
  assert.match(probe().problem, /info\/attributes.*filter driver/);
});

const refusals = [
  ["the pending commit is not in upstream main's history", async (w) => {
    w.git(w.work, "checkout", "-b", "side", w.first);
    const side = await w.commit("side.txt", "only on another branch");
    w.git(w.work, "push", w.up, "side");
    await w.setup({ pendingInstall: side });
  }, /upstream main's history/],
  ["the pending revision differs from the verified revision", async (w) => {
    const path = codexPaths(w.home).state;
    const state = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, JSON.stringify({ ...state, verified: w.tip }));
  }, /no verified update/],
  ["git status would hide an untracked file", async (w) => {
    w.git(w.clone, "config", "status.showUntrackedFiles", "no");
    await writeFile(join(w.clone, "stray.txt"), "mine");
  }, /local changes/],
  ["a tracked file is marked assume-unchanged", async (w) => {
    w.git(w.clone, "update-index", "--assume-unchanged", "codex/install.ps1");
    await appendFile(join(w.clone, "codex/install.ps1"), "\n# not the verified file\n");
  }, /assume-unchanged/],
  ["an ignored attributes file would introduce a filter", async (w) => {
    await appendFile(join(w.clone, ".git", "info", "exclude"), ".gitattributes\n");
    await writeFile(join(w.clone, ".gitattributes"), "*.txt filter=x\n");
  }, /attributes/],
  ["a staged attributes file would introduce a filter", async (w) => {
    await writeFile(join(w.clone, ".gitattributes"), "*.txt filter=x\n");
    w.git(w.clone, "add", ".gitattributes");
    await writeFile(join(w.clone, ".gitattributes"), "# no filter in the worktree\n");
  }, /attributes.*filter/],
  ["the clone has local changes", async (w) => { await writeFile(join(w.clone, "stray.txt"), "mine"); }, /local changes/],
  ["the clone is not on main", async (w) => { w.git(w.clone, "checkout", "-b", "other"); }, /not on branch main/],
  ["the clone's own config defines a filter driver", async (w) => { w.git(w.clone, "config", "--local", "filter.x.smudge", "cat"); }, /filter driver/],
  ["the clone's info/attributes assigns a filter", async (w) => { await appendFile(join(w.clone, ".git", "info", "attributes"), "pending.txt filter=x\n"); }, /info\/attributes.*filter driver/],
  ["the verified commit's .gitattributes assigns a filter", async (w) => {
    await w.setup({ pendingInstall: await w.commit(".gitattributes", "# a comment\n*.txt filter=x\n") });
    w.git(w.work, "push", w.up, "main");
  }, /verified commit assigns a filter driver.*\.gitattributes/],
  ["a nested .gitattributes of the verified commit sets a filter", async (w) => {
    await w.setup({ pendingInstall: await w.commit("deep/dir/.gitattributes", "*.txt filter\n") });
    w.git(w.work, "push", w.up, "main");
  }, /deep\/dir\/\.gitattributes/],
  ["--revision is missing", async () => {}, /--revision/, null],
  ["--revision names another commit than the pending one", async () => {}, /no longer the pending one; start Codex again for a fresh notice/, "a".repeat(40)],
  ["the clone has diverged", async (w) => { w.git(w.clone, "commit", "--allow-empty", "-m", "mine"); }, /diverged/],
  ["an ignored file would be overwritten", async (w) => {
    await appendFile(join(w.clone, ".git", "info", "exclude"), "pending.txt\n");
    await writeFile(join(w.clone, "pending.txt"), "mine, ignored");
  }, /refused the fast-forward/],
  ["no update is pending", async (w) => { await w.setup({ pendingInstall: null }); }, /no verified update is waiting/],
  ["the check was made for another install", async (w) => { await w.setup({ installed: "c".repeat(40) }); }, /no verified update is waiting/],
  ["update.json is missing", async (w) => { await rm(codexPaths(w.home).config); }, /no usable update\.json/],
];
for (const [name, arrange, message, revision] of refusals) {
  test(`--install refuses when ${name}: one line, exit 1, clone unchanged, installer never started`, needsPwsh, async (t) => {
    const w = await world(t);
    await arrange(w);
    const before = w.head();
    const result = await w.install({}, ...(revision === undefined ? [] : [revision]));
    assert.equal(result.code, 1);
    assert.match(result.stderr, message);
    assert.match(result.stderr, /Nothing was changed\.\n$/);
    assert.equal(result.stderr.trim().split("\n").length, 1);
    assert.equal(w.head(), before);
    assert.equal(w.git(w.clone, "for-each-ref", "refs/cache-statusband"), "", "no private ref is left behind");
    assert.equal(await w.record(), null, "the installer was never started");
  });
}

test("--install when Grok already moved the clone past the pending commit says so, makes the next start recheck, and changes nothing else", needsPwsh, async (t) => {
  const w = await world(t);
  w.git(w.clone, "fetch", "origin", "main");
  w.git(w.clone, "merge", "--ff-only", w.tip);
  const result = await w.install();
  assert.equal(result.code, 1);
  assert.equal(result.stderr, `cache-statusband: the checkout is already at a newer commit (${w.tip.slice(0, 7)}); the next Codex start will offer it. Nothing was changed.\n`);
  assert.equal(w.head(), w.tip);
  assert.equal(await w.record(), null, "the installer was never started");
  const state = JSON.parse(await readFile(codexPaths(w.home).state, "utf8"));
  assert.equal(state.lastCheck, 0);
  assert.equal(state.pendingInstall, w.pending, "the rest of the state is kept");
  assert.equal(existsSync(`${codexPaths(w.home).state}.lock`), false, "the lock is released");
});

test("--install finds a pwsh that is a Store App Execution Alias, which refuses stat with EACCES", { skip: process.platform === "win32" ? false : "Store aliases exist on Windows only" }, async (t) => {
  const w = await world(t);
  const alias = "C:\\Users\\x\\AppData\\Local\\Microsoft\\WindowsApps";
  const files = {
    stat: () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); },
    lstat: () => ({ isDirectory: () => false }),
  };
  let asked = 0;
  let said = "";
  await runInstall({ home: w.home, revision: w.pending, env: { PATH: alias }, files, runGit: () => { asked += 1; return { ok: false, out: "", err: "" }; }, stderr: { write: (text) => { said += text; } } });
  assert.doesNotMatch(said, /pwsh.*not found/);
  assert.equal(asked, 1, "it got past the pwsh lookup to the first git call");
});

test("--install refuses before touching the clone when pwsh cannot be found on an absolute PATH entry", async (t) => {
  const w = await world(t);
  const empty = await mkdtemp(join(tmpdir(), "csb-no-pwsh-"));
  t.after(() => rm(empty, { recursive: true, force: true }));
  let asked = 0;
  let said = "";
  const code = await runInstall({ home: w.home, revision: w.pending, env: { PATH: `${empty}${delimiter}relative${delimiter}.` }, runGit: () => { asked += 1; return { ok: false, out: "", err: "" }; }, stderr: { write: (text) => { said += text; } } });
  assert.equal(code, 1);
  assert.match(said, /pwsh.*not found.*Nothing was changed\./);
  assert.equal(asked, 0);
});
