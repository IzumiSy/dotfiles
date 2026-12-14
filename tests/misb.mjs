import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hostCommands } from "../sbx/misb/host.mjs";

const kit = fileURLToPath(new URL("../sbx", import.meta.url));
const uuid = "9ed84422-15bb-491d-bdb8-8ebb3146d68d";
const credential = { id: uuid, token: `sbx-test.${"1".repeat(64)}` };
const piSessions = "/home/agent/.pi/agent/sessions";
const checkout = "/guest/Mixed Workspace";
const piToken = "tid=test;exp=9999999999;proxy-ep=proxy.business.githubcopilot.com;test-secret";
const endpoint = "api.business.githubcopilot.com";
const piArgs = ["auth", "print-bearer-token", "--provider", "github-copilot", "--min-expiry", "5m"];
const exited = (status) => Object.assign(new Error("stub command failed"), { exitCode: status });

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "misb-")));
  const bin = join(root, "bin with spaces");
  const workspace = join(root, "Mixed Workspace");
  const cwd = join(workspace, "subdir");
  const home = join(root, "home with spaces");
  const pictures = join(home, "Pictures");
  const priorCwd = process.cwd();
  const prior = { ...process.env };
  t.after(() => {
    process.chdir(priorCwd);
    if (prior.HOME === undefined) delete process.env.HOME;
    else process.env.HOME = prior.HOME;
    process.env.PATH = prior.PATH;
    if (prior.PI_CODING_AGENT_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prior.PI_CODING_AGENT_DIR;
    if (prior.XDG_STATE_HOME === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prior.XDG_STATE_HOME;
    rmSync(root, { force: true, recursive: true });
  });
  mkdirSync(bin);
  mkdirSync(cwd, { recursive: true });
  mkdirSync(pictures, { recursive: true });
  process.chdir(cwd);
  process.env.HOME = home;
  process.env.PATH = [bin, process.env.PATH].join(delimiter);
  const piDir = join(root, "Pi's config with spaces");
  process.env.PI_CODING_AGENT_DIR = piDir;
  process.env.XDG_STATE_HOME = join(root, "state");
  for (const program of ["sbx", "hc", "herdr-app", "git", "peco"]) {
    writeFileSync(join(bin, program), "#!/bin/sh\nexit 98\n", { mode: 0o700 });
  }
  const pi = join(bin, "pi");
  writeFileSync(pi, `#!/bin/sh
[ "$*" = '${piArgs.join(" ")}' ] || exit 98
printf '%s\\n' "$PI_CODING_AGENT_DIR" '${piToken}'
`, { mode: 0o700 });

  const calls = [];
  const settings = { workspace, inventory: [], token: piToken, machineList: [], choice: "two", ids: ["a7f3c2"] };
  let name, sessionDir;
  function record(key, args, options) {
    calls.push({ key, args, options });
    if (settings.fail === key) throw exited(29);
  }
  function run(program, args, options = {}) {
    const tool = basename(program);
    const [command, sub] = args;
    const key = tool === "git" ? `git ${args.at(-1)}` :
      tool === "sbx" && command === "exec" && sub === "--no-progress" ?
        (args.at(-3) === "/home/agent/.local/bin/hc" ? "sbx start hc" : "sbx init") :
        tool === "sbx" && command === "run" && sub === "-d" ? "sbx detach" :
          tool === "sbx" && command === "secret" ? `sbx secret ${args[2]}` :
          tool === "hc" ? `hc ${sub}` : tool === "herdr-app" ? `app ${sub ?? command}` :
            tool === "sbx" ? `sbx ${command}` : tool;
    record(key, args, options);
    switch (key) {
      case "git --show-toplevel":
        if (settings.noGit) throw exited(128);
        return `${settings.workspace}\n`;
      case "git --git-dir": return `${join(settings.workspace, ".git")}\n`;
      case "git --git-common-dir": return `${join(settings.linked ? root : settings.workspace, ".git")}\n`;
      case "pi":
        assert.equal(program, pi);
        assert.deepEqual(args, piArgs);
        assert.equal((options.env ?? process.env).PI_CODING_AGENT_DIR, piDir);
        return `${settings.token}\n`;
      case "sbx ls": return sub === "--json" ? JSON.stringify(settings.inventory) : "";
      case "sbx create":
        name = args[args.indexOf("--name") + 1];
        sessionDir = args.find((arg) => arg.endsWith(`:${piSessions}`))?.split(":")[0];
        return "";
      case "sbx inspect": return JSON.stringify({ id: uuid, name, kits: [settings.inspectKit ?? kit],
        effective_working_dir: settings.checkout ?? checkout,
        host_mounts: [{ host_path: sessionDir, container_target: piSessions, read_only: settings.readOnlySessions ?? false }] });
      case "hc ls": return JSON.stringify({ machines: settings.machineList });
      case "app status": return '{"layout":"main"}';
      case "app space.new":
        if (settings.appErrors?.length) throw Object.assign(exited(1), { stdout: JSON.stringify({ error: settings.appErrors.shift() }) });
        return '{"space":"remote/sp1"}';
      case "peco":
        if (settings.cancel) throw exited(1);
        return `${settings.choice}\n`;
      case "sbx secret github": case "sbx secret pi-copilot": case "sbx init": case "sbx detach":
      case "sbx exec": case "sbx start hc": case "sbx stop": case "sbx prune": case "hc add": case "hc rm": return "";
      default: assert.fail(`Unexpected command: ${tool} ${args.join(" ")}`);
    }
  }
  const publisher = {
    checkWorkspace(path) { record("publisher check", [path]); },
    async ensure() { record("publisher ensure"); },
    async serviceStatus() { record("publisher status"); return settings.serviceState; },
    async enroll(...args) { record("publisher enroll", args); return credential; },
  };
  const commands = hostCommands({ run, publisher, randomId: () => settings.ids.shift() });
  return {
    root, workspace, pictures, piDir, settings, calls,
    get sessionDir() { return sessionDir; },
    keys: () => calls.map(({ key }) => key),
    call: (key) => calls.find((call) => call.key === key),
    invoke: async (command, ...args) => commands[command](args),
  };
}

test("host CLI does not expose the removed archive command or server commands", () => {
  const cli = fileURLToPath(new URL("../sbx/misb/cli.mjs", import.meta.url));
  const exec = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  const help = exec().stdout;
  assert.match(help, /misb up \[id\] \| down \| ls \[args\.\.\.\] \| prune \[args\.\.\.\] \| service start\/status/);
  for (const command of ["help", "-h", "--help"]) assert.equal(exec(command).stdout, help);
  for (const command of ["serve", "client", "map", "unmap", "open", "exit", "loopback", "archive", "constructor", "__proto__"]) {
    const result = exec(command);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unknown host command/);
  }
});

test("service start and status only operate on the host service", async (t) => {
  const f = fixture(t);
  const messages = [];
  t.mock.method(console, "log", (message) => messages.push(message));
  await f.invoke("service", "start");
  assert.deepEqual(f.keys(), ["publisher ensure"]);
  assert.match(messages.pop(), /is running/);

  for (const [result, code, message] of [
    [{ state: "ready", pid: 1234 }, 0, /^misb service is running \(PID 1234\)\.$/],
    [{ state: "missing" }, 1, /is not running/],
    [{ state: "other" }, 1, /occupied/],
  ]) {
    f.calls.length = 0;
    f.settings.serviceState = result;
    assert.equal(await f.invoke("service", "status"), code);
    assert.deepEqual(f.keys(), ["publisher status"]);
    assert.match(messages.pop(), message);
  }
  f.calls.length = 0;
  for (const args of [[], ["restart"], ["constructor"], ["status", "extra"]]) {
    await assert.rejects(() => f.invoke("service", ...args), /Usage: misb service start \| status/);
  }
  assert.deepEqual(f.calls, []);
});

const sandboxName = (workspace, id) =>
  `sbx-mixed-workspace-${createHash("sha256").update(workspace).digest("hex").slice(0, 12)}-${id}`;

async function status(promise) {
  try { return (await promise) ?? 0; }
  catch (error) { return error.exitCode ?? 1; }
}

test("up initializes the clone and starts the sandbox core before registering and opening a Space", async (t) => {
  const f = fixture(t);
  await f.invoke("up", "manual");
  const name = sandboxName(f.workspace, "manual");
  const mac = process.platform === "darwin";
  assert.deepEqual(f.keys().filter((key) => !key.startsWith("git ")), [
    "sbx ls", "app status", "pi", "publisher check", ...(mac ? ["publisher check"] : []),
    "publisher ensure", "sbx secret github", "sbx secret pi-copilot", "sbx create", "sbx init",
    "sbx detach", "sbx inspect", "publisher enroll", "sbx exec", "sbx start hc", "hc ls", "hc add", "app space.new",
  ]);
  assert.deepEqual(f.calls.filter(({ key }) => key === "publisher check").map(({ args }) => args[0]),
    mac ? [f.workspace, f.pictures] : [f.workspace]);
  assert.deepEqual(f.call("sbx create").args, ["create", "--clone", "--name", name, kit, f.workspace,
    ...(mac ? [`${f.pictures}:ro`] : []), `${f.sessionDir}:${piSessions}`,
    "--kit-arg", `copilot_host=${endpoint}`, "--env", `PI_COPILOT_BASE_URL=https://${endpoint}`]);
  assert.deepEqual(f.call("sbx init").args.slice(0, -1),
    ["exec", "--no-progress", "--user", "agent", name, "/bin/bash", "/tmp/entrypoint.sh", "-c"]);
  assert.ok(f.call("sbx init").args.at(-1).startsWith(`test -w ${piSessions} `));
  assert.deepEqual(f.call("sbx init").options, { capture: true });
  assert.deepEqual(f.call("sbx detach").args, ["run", "-d", "--name", name]);
  assert.equal(f.call("sbx detach").options.quiet, true);
  assert.deepEqual(f.call("publisher enroll").args, [name, uuid]);
  const { args, options } = f.call("sbx exec");
  assert.deepEqual(args, ["exec", "-i", "--user", "agent", name, "node", "/usr/local/lib/misb/save-credential.mjs", uuid]);
  assert.deepEqual(JSON.parse(options.input), credential);
  assert.deepEqual(f.call("sbx start hc").args,
    ["exec", "--no-progress", "--user", "agent", "--env", "SHELL=/bin/bash", name,
      "/home/agent/.local/bin/hc", "server", "start"]);
  assert.deepEqual(f.call("hc add").args, ["machine", "add", `${name}.sbx`, "--name", "mixed-workspace-manual"]);
  const [verb, command, payload] = f.call("app space.new").args;
  assert.deepEqual([verb, command], ["do", "space.new"]);
  assert.deepEqual(JSON.parse(payload), { name: "mixed-workspace-manual", machine: "mixed-workspace-manual", folder: checkout });

  const gitHub = f.call("sbx secret github").args;
  assert.equal(gitHub[gitHub.indexOf("--command") + 1], "gh auth token");
  const copilot = f.call("sbx secret pi-copilot").args;
  const helper = copilot[copilot.indexOf("--command") + 1];
  assert.equal(execFileSync("/bin/sh", ["-c", helper], { encoding: "utf8" }), `${f.piDir}\n${piToken}\n`);
  for (const { args = [] } of f.calls) {
    assert.doesNotMatch(JSON.stringify(args), new RegExp(`test-secret|${credential.token}`));
  }
});

test("guest credential script saves privately and rejects invalid input without replacing the file", (t) => {
  fixture(t);
  const script = fileURLToPath(new URL("../sbx/misb/save-credential.mjs", import.meta.url));
  const save = (input, id = uuid) => spawnSync(process.execPath, [script, id], { input, encoding: "utf8" });
  const dir = join(process.env.HOME, ".local", "state", "misb");
  const saved = join(dir, "publisher.json");
  assert.equal(save(JSON.stringify(credential)).status, 0);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(saved).mode & 0o777, 0o600);
  for (const [input, id] of [
    [`malformed ${credential.token}`, uuid],
    [JSON.stringify({ ...credential, token: "1".repeat(64) }), uuid],
    [JSON.stringify(credential), "00000000-0000-0000-0000-000000000000"],
  ]) {
    const result = save(input, id);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "Could not save the misb publisher credential.\n");
    assert.deepEqual(JSON.parse(readFileSync(saved, "utf8")), credential);
  }
  const next = { ...credential, token: `sbx-test.${"2".repeat(64)}` };
  assert.equal(save(JSON.stringify(next)).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(saved, "utf8")), next);
  assert.deepEqual(readdirSync(dir), ["publisher.json"]);
});

test("up uses a fresh private host session directory even when a sandbox name is reused", async (t) => {
  const f = fixture(t);
  await f.invoke("up", "reuse");
  const first = f.sessionDir;
  const sessionRoot = join(f.root, "state", "misb", "pi-sessions");
  assert.ok(first.startsWith(join(sessionRoot, `${sandboxName(f.workspace, "reuse")}-`)));
  assert.equal(statSync(sessionRoot).mode & 0o777, 0o700);
  assert.equal(statSync(first).mode & 0o777, 0o700);
  const file = join(first, "session.jsonl");
  writeFileSync(file, "original session\n");
  await f.invoke("prune");
  await f.invoke("up", "reuse");
  assert.notEqual(f.sessionDir, first);
  assert.equal(readFileSync(file, "utf8"), "original session\n");
});

test("up on macOS refuses a missing or symlinked Pictures directory before registering secrets", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const f = fixture(t);
  rmSync(f.pictures, { recursive: true });
  await assert.rejects(() => f.invoke("up", "screenshots"), /requires ~\/Pictures to be a real directory/);
  symlinkSync(f.root, f.pictures);
  await assert.rejects(() => f.invoke("up", "screenshots"), /requires ~\/Pictures to be a real directory/);
  assert.equal(f.call("sbx secret github"), undefined);
  assert.equal(f.call("sbx create"), undefined);
});

test("up retries occupied generated IDs and uses an available hc machine name", async (t) => {
  const f = fixture(t);
  const existing = sandboxName(f.workspace, "a7f3c2");
  f.settings.inventory = [{ name: existing, status: "stopped" }];
  await assert.rejects(() => f.invoke("up", "a7f3c2"), /already exists/);
  assert.equal(f.call("sbx create"), undefined);

  f.settings.ids = ["a7f3c2", "91cd04"];
  const label = "mixed-workspace-91cd04";
  f.settings.machineList = [{ name: label, target: "other.sbx" }];
  const chosen = sandboxName(f.workspace, "91cd04");
  await f.invoke("up");
  assert.equal(f.call("sbx create").args[3], chosen);
  const machine = f.call("hc add").args[4];
  assert.notEqual(machine, label);
  assert.match(machine, /^[a-z0-9][a-z0-9-]{0,31}$/);
  assert.equal(JSON.parse(f.call("app space.new").args[2]).machine, machine);

  f.calls.length = 0;
  f.settings.machineList = [{ name: "already-registered", target: `${chosen}.sbx` }];
  await f.invoke("up", "91cd04");
  assert.equal(f.call("hc add"), undefined);
  assert.equal(JSON.parse(f.call("app space.new").args[2]).machine, "already-registered");

  f.calls.length = 0;
  await f.invoke("up", "twenty-character-id1");
  const longName = JSON.parse(f.call("app space.new").args[2]);
  assert.equal(longName.name, "mixed-workspace-twenty-character-id1");
  assert.match(longName.machine, /^[a-z0-9][a-z0-9-]{0,31}$/);
});

test("up rejects invalid IDs, unsupported checkouts, and invalid Copilot endpoints before secret registration", async (t) => {
  const f = fixture(t);
  for (const args of [["--rm"], ["-bad"], ["two args"], ["one", "two"]]) {
    await assert.rejects(() => f.invoke("up", ...args));
    assert.deepEqual(f.calls, []);
  }
  for (const state of ["noGit", "linked"]) {
    f.settings[state] = true;
    await assert.rejects(() => f.invoke("up", "invalid"));
    assert.ok(f.keys().every((key) => key.startsWith("git ")));
    f.settings[state] = false;
    f.calls.length = 0;
  }
  for (const token of ["", "test-secret", "proxy-ep=proxy.attacker.invalid;test-secret",
    "proxy-ep=proxy.business.githubcopilot.com.evil;test-secret", "proxy-ep=proxy.githubcopilot.com/path;test-secret"]) {
    f.settings.token = token;
    await assert.rejects(() => f.invoke("up", "invalid"), (error) => !error.message.includes("test-secret"));
    assert.equal(f.call("sbx secret github"), undefined);
    assert.equal(f.call("sbx secret pi-copilot"), undefined);
  }
  f.settings.token = "proxy-ep=proxy.githubcopilot.com;test-secret";
  await f.invoke("up", "public");
  assert.ok(f.call("sbx create").args.includes("copilot_host=api.githubcopilot.com"));
});

test("a failed initialization, enrollment, or core startup does not register with hc", async (t) => {
  const f = fixture(t);
  for (const stage of ["pi", "publisher check", "publisher ensure", "sbx secret github", "sbx secret pi-copilot",
    "sbx create", "sbx init", "sbx detach", "sbx inspect", "publisher enroll", "sbx exec", "sbx start hc"]) {
    f.calls.length = 0;
    f.settings.fail = stage;
    await assert.rejects(() => f.invoke("up", "failed"));
    assert.equal(f.keys().at(-1), stage);
    assert.equal(f.call("hc ls"), undefined);
  }
  delete f.settings.fail;
  f.calls.length = 0;
  f.settings.inspectKit = "/wrong/kit";
  await assert.rejects(() => f.invoke("up", "wrong-kit"));
  assert.equal(f.keys().at(-1), "sbx inspect");
  delete f.settings.inspectKit;
  f.settings.readOnlySessions = true;
  await assert.rejects(() => f.invoke("up", "read-only"), /Cannot verify the writable Pi session mount/);
  assert.equal(f.call("publisher enroll"), undefined);

  f.calls.length = 0;
  delete f.settings.readOnlySessions;
  f.settings.checkout = "relative/path";
  await assert.rejects(() => f.invoke("up", "bad-checkout"), /Cannot locate the Sandbox checkout/);
  assert.equal(f.call("hc add"), undefined);
});

test("up checks that the app is open and retries only if its machine layout is not ready", async (t) => {
  const f = fixture(t);
  f.settings.fail = "app status";
  await assert.rejects(() => f.invoke("up"), /Open Herdr App/);
  assert.equal(f.call("sbx create"), undefined);
  delete f.settings.fail;
  f.settings.appErrors = ["This machine's layout is unavailable. Try again when it reconnects."];
  await f.invoke("up", "ready");
  assert.equal(f.keys().filter(key => key === "app space.new").length, 2);
  assert.equal(f.keys().filter(key => key === "hc add").length, 1);

  f.calls.length = 0;
  f.settings.appErrors = ["Folder not found"];
  await assert.rejects(() => f.invoke("up", "bad-folder"), /Sandbox is running.*Folder not found/);
  assert.equal(f.keys().filter(key => key === "app space.new").length, 1);
  assert.equal(f.call("sbx stop"), undefined);

  f.calls.length = 0;
  f.settings.fail = "hc add";
  assert.equal(await status(f.invoke("up", "bad-machine")), 29);
  assert.equal(f.call("app space.new"), undefined);
});

test("down removes profiles for the selected Sandbox before stopping it", async (t) => {
  const f = fixture(t);
  f.settings.inventory = [{ name: "two", status: "running" }];
  f.settings.machineList = [
    { name: "two", target: "one.sbx" },
    { name: "two-primary", target: "two.sbx" },
    { name: "two-extra", target: "two.sbx", session: "other" },
    { name: "not-ssh", target: "two.sbx", via: true },
  ];
  await f.invoke("down");
  assert.deepEqual(f.keys(), ["sbx ls", "peco", "hc ls", "hc rm", "hc rm", "sbx stop"]);
  assert.deepEqual(f.calls.slice(3).map(({ args }) => args), [
    ["machine", "rm", "--", "two-primary"], ["machine", "rm", "--", "two-extra"], ["stop", "two"],
  ]);
});

test("down does not stop if hc removal fails or a profile name is invalid", async (t) => {
  const f = fixture(t);
  f.settings.inventory = [{ name: "two", status: "running" }];
  f.settings.machineList = [{ name: "--help", target: "two.sbx" }];
  await assert.rejects(() => f.invoke("down"), /Invalid hc machine list/);
  assert.deepEqual(f.keys(), ["sbx ls", "peco", "hc ls"]);

  f.calls.length = 0;
  f.settings.machineList[0].name = "two-primary";
  f.settings.fail = "hc rm";
  assert.equal(await status(f.invoke("down")), 29);
  assert.deepEqual(f.keys(), ["sbx ls", "peco", "hc ls", "hc rm"]);
});

test("down stops one listed sandbox even without a profile; ls and prune forward arguments unchanged", async (t) => {
  const f = fixture(t);
  f.settings.inventory = [{ name: "stopped", status: "stopped" }, ...["sbx-kit-builder", "one", "two", "--all"].map(
    (name) => ({ name, status: "running" }))];
  await f.invoke("down");
  assert.deepEqual(f.call("peco").args, ["--prompt", "Sandbox> ", "--on-cancel", "error"]);
  assert.deepEqual(f.call("peco").options.input.trimEnd().split("\n"), ["one", "two"]);
  assert.deepEqual(f.call("sbx stop").args, ["stop", "two"]);

  for (const choice of ["", "one\ntwo", "sbx-kit-builder", "stopped", "--all", "fabricated"]) {
    f.calls.length = 0;
    f.settings.choice = choice;
    assert.equal(await status(f.invoke("down")), choice ? 1 : 130);
    assert.deepEqual(f.keys(), ["sbx ls", "peco"]);
  }
  f.settings.cancel = true;
  assert.equal(await status(f.invoke("down")), 130);
  f.calls.length = 0;
  f.settings.inventory = [];
  await assert.rejects(() => f.invoke("down"));
  assert.deepEqual(f.keys(), ["sbx ls"]);
  f.calls.length = 0;
  await assert.rejects(() => f.invoke("down", "unexpected"));
  assert.deepEqual(f.calls, []);

  await f.invoke("ls", "--format", "yaml");
  await f.invoke("prune", "--dry-run", "--filter", "until=48h");
  assert.deepEqual(f.calls.map(({ args }) => args), [
    ["ls", "--format", "yaml"], ["prune", "--dry-run", "--filter", "until=48h"],
  ]);
});
