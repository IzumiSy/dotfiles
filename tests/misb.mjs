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
const credential = { id: uuid, token: "1".repeat(64) };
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
  for (const program of ["sbx", "herdr", "git", "peco"]) {
    writeFileSync(join(bin, program), "#!/bin/sh\nexit 98\n", { mode: 0o700 });
  }
  const pi = join(bin, "pi");
  writeFileSync(pi, `#!/bin/sh
[ "$*" = '${piArgs.join(" ")}' ] || exit 98
printf '%s\\n' "$PI_CODING_AGENT_DIR" '${piToken}'
`, { mode: 0o700 });

  const calls = [];
  const settings = { workspace, inventory: [], token: piToken, machineList: [], choice: "two", ids: ["a7f3c2"] };
  let name;
  function record(key, args, options) {
    calls.push({ key, args, options });
    if (settings.fail === key) throw exited(29);
  }
  function run(program, args, options = {}) {
    const tool = basename(program);
    const [command, sub] = args;
    const key = tool === "sbx" && command === "--no-input" && sub === "cp" ? "sbx cp" :
      tool === "git" ? `git ${args.at(-1)}` :
      tool === "sbx" && command === "exec" && sub === "--no-progress" ? "sbx init" :
        tool === "sbx" && command === "run" && sub === "-d" ? "sbx detach" :
          tool === "sbx" && command === "secret" ? `sbx secret ${args[2]}` :
          tool === "herdr" ? `herdr ${sub}` : tool === "sbx" ? `sbx ${command}` : tool;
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
      case "sbx create": name = args[args.indexOf("--name") + 1]; return "";
      case "sbx inspect": return JSON.stringify(settings.archiveByName?.[sub] ?? settings.archiveInfo ??
        { id: uuid, name, kits: [settings.inspectKit ?? kit] });
      case "sbx cp": return settings.copy(args.at(-1), args.at(-2));
      case "herdr list": return JSON.stringify(settings.machineList);
      case "peco":
        if (settings.cancel) throw exited(1);
        return `${settings.choice}\n`;
      case "sbx secret github": case "sbx secret pi-copilot": case "sbx init": case "sbx detach":
      case "sbx exec": case "sbx stop": case "sbx prune": case "herdr add": case "herdr remove": return "";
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
    keys: () => calls.map(({ key }) => key),
    call: (key) => calls.find((call) => call.key === key),
    invoke: async (command, ...args) => commands[command](args),
  };
}

test("host CLI keeps the legacy command set and does not expose server commands", () => {
  const cli = fileURLToPath(new URL("../sbx/misb/cli.mjs", import.meta.url));
  const exec = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  const help = exec().stdout;
  assert.match(help, /misb up \[id\] \| down \| ls \[args\.\.\.\] \| prune \[args\.\.\.\] \| archive \[sandbox-name\] \| service start\/status/);
  for (const command of ["help", "-h", "--help"]) assert.equal(exec(command).stdout, help);
  for (const command of ["serve", "client", "map", "unmap", "open", "exit", "constructor", "__proto__"]) {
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
    [{ state: "ready" }, 0, /^misb service is running\.$/],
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

test("archive saves private, separate Pi snapshots without changing sandbox state", async (t) => {
  const f = fixture(t);
  const name = "sbx-dotfiles-task";
  const cwd = "--workspace--";
  const payload = '{"type":"session","id":"test"}\n';
  f.settings.archiveInfo = { name, id: uuid, state: "running" };
  f.settings.copy = (dest) => {
    mkdirSync(join(dest, cwd), { recursive: true });
    writeFileSync(join(dest, cwd, "session.jsonl"), payload);
    writeFileSync(join(dest, cwd, "auth.json"), "not a session");
    symlinkSync("auth.json", join(dest, cwd, "linked.jsonl"));
    symlinkSync(cwd, join(dest, "linked-workspace"));
  };
  t.mock.method(console, "log", () => {});
  await f.invoke("archive", name);
  assert.deepEqual(f.keys(), ["sbx inspect", "sbx cp", "sbx inspect"]);
  assert.deepEqual(f.call("sbx cp").args.slice(0, -1), ["--no-input", "cp", `${name}:/home/agent/.pi/agent/sessions`]);
  await f.invoke("archive", name);
  const root = join(f.root, "state", "misb", "pi-sessions", uuid);
  const snapshots = readdirSync(root);
  assert.equal(snapshots.length, 2);
  for (const snapshot of snapshots.map((entry) => join(root, entry))) {
    assert.deepEqual(readdirSync(snapshot).sort(), [cwd, "sandbox.json"]);
    assert.equal(statSync(snapshot).mode & 0o777, 0o700);
    assert.equal(statSync(join(snapshot, cwd, "session.jsonl")).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(join(snapshot, cwd)), ["session.jsonl"]);
    assert.equal(readFileSync(join(snapshot, cwd, "session.jsonl"), "utf8"), payload);
    assert.equal(JSON.parse(readFileSync(join(snapshot, "sandbox.json"), "utf8")).id, uuid);
  }
});

test("archive rejects invalid targets and never publishes failed or empty copies", async (t) => {
  const f = fixture(t);
  await assert.rejects(() => f.invoke("archive", "--help"), /Usage/);
  assert.deepEqual(f.keys(), []);
  f.settings.archiveInfo = { name: "sandbox", id: "../../escape", state: "running" };
  await assert.rejects(() => f.invoke("archive", "sandbox"), /Cannot verify/);
  assert.deepEqual(f.keys(), ["sbx inspect"]);
  f.settings.archiveInfo.id = uuid;
  f.settings.archiveInfo.host_mounts = [{ host_path: f.root }];
  await assert.rejects(() => f.invoke("archive", "sandbox"), /must not expose host misb state/);
  assert.equal(f.keys().includes("sbx cp"), false);
  delete f.settings.archiveInfo.host_mounts;
  f.settings.copy = (dest) => { mkdirSync(dest); throw exited(29); };
  assert.equal(await status(f.invoke("archive", "sandbox")), 29);
  const root = join(f.root, "state", "misb", "pi-sessions", uuid);
  assert.deepEqual(readdirSync(root), []);
  f.settings.copy = (dest) => { mkdirSync(dest); };
  await assert.rejects(() => f.invoke("archive", "sandbox"), /No Pi session files/);
  assert.deepEqual(readdirSync(root), []);
  f.settings.copy = () => { f.settings.archiveInfo.id = "another-id"; };
  await assert.rejects(() => f.invoke("archive", "sandbox"), /sandbox changed/);
  assert.deepEqual(readdirSync(root), []);
});

test("archive without a name attempts every running sandbox and reports partial failure", async (t) => {
  const f = fixture(t);
  const names = ["broken", "first", "second", "just-stopped", "stopped", "sbx-kit-builder"];
  f.settings.inventory = names.map((name, i) => ({ name, id: `${i}${uuid.slice(1)}`, status: name === "stopped" ? "stopped" : "running" }));
  f.settings.archiveByName = Object.fromEntries(f.settings.inventory.map((row) => [row.name, {
    ...row, state: row.name === "just-stopped" ? "stopped" : row.status,
  }]));
  f.settings.copy = (dest, source) => {
    if (source.startsWith("broken:")) throw exited(29);
    mkdirSync(join(dest, "--workspace--"), { recursive: true });
    writeFileSync(join(dest, "--workspace--", "session.jsonl"), '{"type":"session"}\n');
  };
  t.mock.method(console, "log", () => {});
  const errors = t.mock.method(console, "error", () => {});
  assert.equal(await f.invoke("archive"), 1);
  assert.deepEqual(f.calls.filter(({ key }) => key === "sbx cp").map(({ args }) => args.at(-2).split(":")[0]),
    ["broken", "first", "second"]);
  assert.deepEqual(f.calls.filter(({ key }) => key === "sbx inspect").map(({ args }) => args[1]),
    ["broken", "first", "first", "second", "second", "just-stopped"]);
  assert.match(errors.mock.calls[0].arguments[0], /Could not archive broken/);
  assert.match(errors.mock.calls[1].arguments[0], /Could not archive just-stopped/);
  for (const name of ["first", "second"]) {
    const root = join(f.root, "state", "misb", "pi-sessions", f.settings.archiveByName[name].id);
    assert.equal(readdirSync(root).length, 1);
  }
});

test("archive without a name is a no-op when no sandboxes are running", async (t) => {
  const f = fixture(t);
  f.settings.inventory = [{ name: "stopped", id: uuid, status: "stopped" }];
  const log = t.mock.method(console, "log", () => {});
  assert.equal(await f.invoke("archive"), 0);
  assert.deepEqual(f.keys(), ["sbx ls"]);
  assert.match(log.mock.calls[0].arguments[0], /No running sandboxes/);
});

const sandboxName = (workspace, id) =>
  `sbx-mixed-workspace-${createHash("sha256").update(workspace).digest("hex").slice(0, 12)}-${id}`;

async function status(promise) {
  try { return (await promise) ?? 0; }
  catch (error) { return error.exitCode ?? 1; }
}

test("up initializes the clone without attaching a terminal, then detaches, enrolls, and registers", async (t) => {
  const f = fixture(t);
  await f.invoke("up", "manual");
  const name = sandboxName(f.workspace, "manual");
  const mac = process.platform === "darwin";
  assert.deepEqual(f.keys().filter((key) => !key.startsWith("git ")), [
    "sbx ls", "pi", "publisher check", ...(mac ? ["publisher check"] : []),
    "sbx secret github", "sbx secret pi-copilot", "sbx create", "sbx init",
    "sbx detach", "sbx inspect", "publisher ensure", "publisher enroll", "sbx exec", "herdr list", "herdr add",
  ]);
  assert.deepEqual(f.calls.filter(({ key }) => key === "publisher check").map(({ args }) => args[0]),
    mac ? [f.workspace, f.pictures] : [f.workspace]);
  assert.deepEqual(f.call("sbx create").args, ["create", "--clone", "--name", name, kit, f.workspace,
    ...(mac ? [`${f.pictures}:/home/agent/Pictures:ro`] : []),
    "--kit-arg", `copilot_host=${endpoint}`, "--env", `PI_COPILOT_BASE_URL=https://${endpoint}`]);
  assert.deepEqual(f.call("sbx init").args,
    ["exec", "--no-progress", "--user", "agent", name, "/bin/bash", "/tmp/entrypoint.sh", "-c", ":"]);
  assert.deepEqual(f.call("sbx init").options, { capture: true });
  assert.deepEqual(f.call("sbx detach").args, ["run", "-d", "--name", name]);
  assert.equal(f.call("sbx detach").options.quiet, true);
  assert.deepEqual(f.call("publisher enroll").args, [name, uuid]);
  const { args, options } = f.call("sbx exec");
  assert.deepEqual(args.slice(0, 5), ["exec", "-i", name, "sh", "-c"]);
  assert.deepEqual(args.slice(-2), ["sh", uuid]);
  assert.deepEqual(JSON.parse(options.input), credential);
  const guestDir = join(f.root, "guest");
  const save = (input) => spawnSync("/bin/sh", ["-c", args[5].replace(
    "dir=/home/agent/.local/state/misb", "dir=$MISB_TEST_GUEST_DIR"), "sh", uuid], {
    env: { ...process.env, MISB_TEST_GUEST_DIR: guestDir }, input,
  }).status;
  const saved = join(guestDir, "publisher.json");
  assert.equal(save(options.input), 0);
  assert.equal(statSync(saved).mode & 0o777, 0o600);
  assert.notEqual(save('{"token":"bad"}'), 0);
  assert.deepEqual(JSON.parse(readFileSync(saved, "utf8")), credential);
  assert.deepEqual(f.call("herdr add").args,
    ["machine", "add", `${name}.sbx`, "--label", "mixed-workspace-manual", "--remote-session", "default"]);

  const gitHub = f.call("sbx secret github").args;
  assert.equal(gitHub[gitHub.indexOf("--command") + 1], "gh auth token");
  const copilot = f.call("sbx secret pi-copilot").args;
  const helper = copilot[copilot.indexOf("--command") + 1];
  assert.equal(execFileSync("/bin/sh", ["-c", helper], { encoding: "utf8" }), `${f.piDir}\n${piToken}\n`);
  for (const { args = [] } of f.calls) {
    assert.doesNotMatch(JSON.stringify(args), new RegExp(`test-secret|${credential.token}`));
  }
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

test("up retries occupied generated IDs; explicit IDs are not reused; Herdr labels are collision-safe", async (t) => {
  const f = fixture(t);
  const existing = sandboxName(f.workspace, "a7f3c2");
  f.settings.inventory = [{ name: existing, status: "stopped" }];
  await assert.rejects(() => f.invoke("up", "a7f3c2"), /already exists/);
  assert.equal(f.call("sbx create"), undefined);

  f.settings.ids = ["a7f3c2", "91cd04"];
  f.settings.machineList = [{ label: "mixed-workspace-91cd04", target: "other.sbx", session: "default" }];
  const chosen = sandboxName(f.workspace, "91cd04");
  await f.invoke("up");
  assert.equal(f.call("sbx create").args[3], chosen);
  assert.equal(f.call("herdr add").args[4], chosen);

  f.calls.length = 0;
  f.settings.machineList = [{ target: `${chosen}.sbx`, session: "default" }];
  await f.invoke("up", "91cd04");
  assert.equal(f.call("herdr add"), undefined);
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

test("a failed initialization or enrollment does not register with Herdr", async (t) => {
  const f = fixture(t);
  for (const stage of ["pi", "publisher check", "sbx secret github", "sbx secret pi-copilot", "sbx create", "sbx init",
    "sbx detach", "sbx inspect", "publisher ensure", "publisher enroll", "sbx exec"]) {
    f.calls.length = 0;
    f.settings.fail = stage;
    await assert.rejects(() => f.invoke("up", "failed"));
    assert.equal(f.keys().at(-1), stage);
    assert.equal(f.call("herdr list"), undefined);
  }
  delete f.settings.fail;
  f.calls.length = 0;
  f.settings.inspectKit = "/wrong/kit";
  await assert.rejects(() => f.invoke("up", "wrong-kit"));
  assert.equal(f.keys().at(-1), "sbx inspect");
});

test("down removes profiles for the selected Sandbox before stopping it", async (t) => {
  const f = fixture(t);
  f.settings.inventory = [{ name: "two", status: "running" }];
  const primary = "1".repeat(32);
  const extra = "2".repeat(32);
  f.settings.machineList = [
    { id: "0".repeat(32), target: "one.sbx", label: "two" },
    { id: primary, target: "two.sbx", session: "default" },
    { id: extra, target: "two.sbx", session: "other" },
  ];
  const done = f.invoke("down");
  await new Promise(setImmediate);
  assert.deepEqual(f.keys(), ["sbx ls", "peco", "herdr list", "herdr remove", "herdr remove"]);
  await done;
  assert.deepEqual(f.calls.slice(3).map(({ args }) => args), [
    ["machine", "remove", primary], ["machine", "remove", extra], ["stop", "two"],
  ]);
});

test("down does not stop if Herdr removal fails or the matching profile ID is invalid", async (t) => {
  const f = fixture(t);
  f.settings.inventory = [{ name: "two", status: "running" }];
  f.settings.machineList = [{ id: "--help", target: "two.sbx" }];
  await assert.rejects(() => f.invoke("down"), /Invalid Herdr machine profile ID/);
  assert.deepEqual(f.keys(), ["sbx ls", "peco", "herdr list"]);

  f.calls.length = 0;
  f.settings.machineList[0].id = "1".repeat(32);
  f.settings.fail = "herdr remove";
  assert.equal(await status(f.invoke("down")), 29);
  assert.deepEqual(f.keys(), ["sbx ls", "peco", "herdr list", "herdr remove"]);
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
