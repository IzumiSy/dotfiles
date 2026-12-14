import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, constants, lstatSync, mkdtempSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import * as hostPublisher from "./server.mjs";

const kit = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const namePattern = /^[a-z0-9][a-z0-9.-]{0,62}$/i;
const piSessions = "/home/agent/.pi/agent/sessions";
const piArgs = ["auth", "print-bearer-token", "--provider", "github-copilot", "--min-expiry", "5m"];
const withoutNewline = (text) => text.replace(/\n+$/, "");
const quote = (arg) => `'${arg.replaceAll("'", "'\\''")}'`;

function findTool(tool) {
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(isAbsolute)) {
    const path = join(dir, tool);
    try {
      if (statSync(path).isFile()) {
        accessSync(path, constants.X_OK);
        return path;
      }
    } catch { /* look in the next PATH entry */ }
  }
  throw new Error(`misb requires ${tool} on the host PATH.`);
}

function runCommand(program, args, { capture, captureFailure, quiet, silent, input, env } = {}) {
  const result = spawnSync(program, args, {
    encoding: "utf8", env, input,
    stdio: [input === undefined ? "inherit" : "pipe", capture ? "pipe" : quiet ? "ignore" : "inherit",
      silent ? "ignore" : "inherit"],
  });
  if (result.error) throw new Error(`Could not run ${basename(program)}: ${result.error.code ?? "spawn failed"}`);
  if (result.status !== 0) {
    if (result.status === null) throw new Error(`${basename(program)} was interrupted by ${result.signal}.`);
    const error = Object.assign(new Error(), { exitCode: result.status });
    if (captureFailure) error.stdout = result.stdout;
    throw error;
  }
  return result.stdout ?? "";
}

async function up(args, { run, publisher, randomId }) {
  const [id] = args;
  if (args.length > 1 || (id !== undefined && !/^[a-z0-9][a-z0-9-]{0,19}$/.test(id))) {
    throw new Error("Usage: misb up [id] (1–20 lowercase letters, digits, or internal hyphens)");
  }
  const git = findTool("git");
  const sbx = findTool("sbx");
  const hc = findTool("hc");
  const app = findTool("herdr-app");
  const gitPath = (...flags) => withoutNewline(run(git, ["rev-parse", ...flags], { capture: true, silent: true }));
  let workspace;
  try { workspace = gitPath("--show-toplevel"); }
  catch { throw new Error("misb up requires a main Git checkout."); }
  let gitDir, commonDir;
  try {
    gitDir = gitPath("--path-format=absolute", "--git-dir");
    commonDir = gitPath("--path-format=absolute", "--git-common-dir");
  } catch { throw new Error("Could not verify the Git checkout."); }
  if (!isAbsolute(workspace) || !isAbsolute(gitDir) || gitDir !== commonDir) {
    throw new Error("misb up requires the main Git checkout; linked worktrees are not supported in clone mode.");
  }
  const slug = basename(workspace).replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()
    .replace(/^-|-$/g, "").slice(0, 20).replace(/-$/, "") || "workspace";
  const hash = createHash("sha256").update(workspace).digest("hex").slice(0, 12);
  const inventory = JSON.parse(run(sbx, ["ls", "--json"], { capture: true }));
  if (!Array.isArray(inventory) || !inventory.every((row) => typeof row?.name === "string")) {
    throw new Error("Invalid sbx inventory.");
  }
  const names = new Set(inventory.map((row) => row.name));
  let name, label;
  for (let attempt = 0; attempt < 10; attempt++) {
    const suffix = id ?? randomId();
    label = `${slug}-${suffix}`;
    name = `sbx-${slug}-${hash}-${suffix}`;
    if (!names.has(name)) break;
    if (id !== undefined) throw new Error(`Sandbox ${name} already exists; choose a different ID.`);
  }
  if (names.has(name)) throw new Error("Could not find an unused sandbox ID.");
  try { run(app, ["status"], { capture: true }); }
  catch { throw new Error("Open Herdr App before running misb up."); }
  console.log(`Creating sandbox ${label} (${name}).`);

  const pi = findTool("pi");
  const home = homedir();
  const piDir = process.env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent");
  if (!isAbsolute(piDir)) throw new Error("misb up requires an absolute Pi authentication path.");
  let token;
  try {
    token = run(pi, piArgs, { capture: true, silent: true, env: { ...process.env, PI_CODING_AGENT_DIR: piDir } });
  } catch (error) {
    throw Object.assign(new Error("Could not resolve host Pi Copilot token; check the host Pi login."),
      { exitCode: error.exitCode });
  }
  const endpoint = withoutNewline(token).split(";")
    .find((field) => /^proxy-ep=proxy\.([a-z0-9-]+\.)?githubcopilot\.com$/.test(field));
  if (!endpoint) throw new Error("Host Pi token has no supported Copilot API endpoint.");
  const copilotHost = endpoint.replace(/^proxy-ep=proxy\./, "api.");
  publisher.checkWorkspace(workspace);
  const workspaces = [workspace];
  if (process.platform === "darwin") {
    const pictures = join(home, "Pictures");
    if (!isAbsolute(pictures) || pictures.includes(":") || !lstatSync(pictures, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error("misb up requires ~/Pictures to be a real directory at an absolute path without colons.");
    }
    publisher.checkWorkspace(pictures);
    workspaces.push(`${pictures}:ro`);
  }
  const sessionRoot = realpathSync(hostPublisher.prepareState(join(hostPublisher.prepareState(), "pi-sessions")));
  if (sessionRoot.includes(":")) throw new Error("misb Pi session storage path must not contain colons.");
  await publisher.ensure();
  // sbx executes this string via a shell. Only quote paths and fixed arguments, never the token.
  const copilot = ["env", `HOME=${home}`, `PATH=${process.env.PATH ?? ""}`, `PI_CODING_AGENT_DIR=${piDir}`,
    pi, ...piArgs].map(quote).join(" ");
  run(sbx, ["secret", "set", "github", "--sandbox", name, "--force", "--command", "gh auth token", "--refresh", "on-demand"], { quiet: true });
  run(sbx, ["secret", "set", "pi-copilot", "--sandbox", name, "--force", "--command", copilot, "--refresh", "1m"], { quiet: true });

  const sessionDir = mkdtempSync(join(sessionRoot, `${name}-`));
  run(sbx, ["create", "--clone", "--name", name, kit, ...workspaces, `${sessionDir}:${piSessions}`,
    "--kit-arg", `copilot_host=${copilotHost}`, "--env", `PI_COPILOT_BASE_URL=https://${copilotHost}`]);
  run(sbx, ["exec", "--no-progress", "--user", "agent", name, "/bin/bash", "/tmp/entrypoint.sh", "-c",
    `test -w ${piSessions} || { echo 'Pi session mount is not writable.' >&2; exit 1; }`], { capture: true });
  run(sbx, ["run", "-d", "--name", name], { quiet: true });

  const info = JSON.parse(run(sbx, ["inspect", name, "--json"], { capture: true }));
  if (info?.name !== name || !Array.isArray(info.kits) || info.kits.length !== 1 || info.kits[0] !== kit ||
      typeof info.id !== "string" || !uuid.test(info.id)) {
    throw new Error("Cannot verify the newly created sandbox.");
  }
  if (!Array.isArray(info.host_mounts) || !info.host_mounts.some((mount) =>
    mount?.host_path === sessionDir && mount.container_target === piSessions && mount.read_only !== true)) {
    throw new Error("Cannot verify the writable Pi session mount.");
  }
  const folder = info.effective_working_dir;
  if (typeof folder !== "string" || !isAbsolute(folder)) throw new Error("Cannot locate the Sandbox checkout.");
  console.log(`Pi sessions: ${sessionDir}`);
  const enrollment = await publisher.enroll(name, info.id);
  // Keep the token off the command line.
  run(sbx, ["exec", "-i", "--user", "agent", name, "node", "/usr/local/lib/misb/save-credential.mjs", info.id],
    { input: JSON.stringify(enrollment) });

  // Start with the sbx runtime environment before hc's SSH connection can auto-start the core.
  run(sbx, ["exec", "--no-progress", "--user", "agent", "--env", "SHELL=/bin/bash", name,
    "/home/agent/.local/bin/hc", "server", "start"], { quiet: true });
  await registerAndOpenSpace({ name, label, folder }, { hc, app, run });
}

async function registerAndOpenSpace({ name, label, folder }, { hc, app, run }) {
  const target = `${name}.sbx`;
  const machines = hostPublisher.parseMachineList(run(hc, ["machine", "ls", "--json"], { capture: true }));
  const existing = machines.find((m) => !m.via && m.target === target && (m.session == null || m.session === "default"));
  if (existing?.temporary) throw new Error(`Machine ${existing.name} is temporary and cannot open a Herdr App Space. Forget it before registering ${target} again.`);
  // hc limits machine names to 32 characters; keep the Space's full display name.
  const machine = existing?.name ?? (label.length > 32 || machines.some((m) => m.name === label)
    ? `${label.slice(0, 19)}-${createHash("sha256").update(name).digest("hex").slice(0, 12)}` : label);
  if (!existing) run(hc, ["machine", "add", target, "--name", machine]);
  await openSpace(app, { name: label, machine, folder }, run);
}

async function openSpace(app, { name, machine, folder }, run) {
  const args = ["do", "space.new", JSON.stringify({ name, machine, folder })];
  for (let attempt = 0; ; attempt++) {
    try {
      const reply = JSON.parse(run(app, args, { capture: true, captureFailure: true }));
      if (typeof reply?.space !== "string" || !reply.space) throw new Error("Herdr App did not return a Space ID.");
      console.log(`Opened Herdr App Space ${name} on ${machine}.`);
      return;
    } catch (error) {
      let detail;
      try { detail = JSON.parse(error.stdout)?.error; } catch { /* no App reply */ }
      // Only retry rejections before spawning, not timeouts or ambiguous replies.
      if (attempt < 19 && (detail === `Herdr has no machine called ${machine}. See hc machine ls; machines added with --temp stay out of Herdr.` ||
          detail === "This machine's layout is unavailable. Try again when it reconnects.")) {
        await delay(250);
        continue;
      }
      throw Object.assign(new Error(`Sandbox is running on ${machine}, but its Space did not open (${detail || error.message || "no Herdr App reply"}). Open it from Spaces in Herdr App.`),
        { exitCode: error.exitCode });
    }
  }
}

async function down(args, run) {
  if (args.length) throw new Error("Usage: misb down");
  const sbx = findTool("sbx");
  const peco = findTool("peco");
  const inventory = JSON.parse(run(sbx, ["ls", "--json"], { capture: true }));
  if (!Array.isArray(inventory)) throw new Error("Invalid sbx inventory.");
  const names = inventory.filter((row) => row?.status === "running" && row.name !== "sbx-kit-builder" &&
    typeof row.name === "string" && namePattern.test(row.name)).map((row) => row.name);
  if (!names.length) throw new Error("No running sandboxes.");
  let selected;
  try {
    selected = run(peco, ["--prompt", "Sandbox> ", "--on-cancel", "error"], { capture: true, input: `${names.join("\n")}\n` })
      .replace(/\r?\n$/, "");
  } catch (error) {
    if (error.exitCode) return 130;
    throw error;
  }
  if (!selected) return 130;
  if (!names.includes(selected)) throw new Error("Select exactly one running sandbox.");
  const hc = findTool("hc");
  await hostPublisher.stopSandbox(selected, {
    hc: (args) => run(hc, args, { capture: args[1] === "ls" }),
    stop: () => run(sbx, ["stop", selected]),
  });
}

async function service(args, publisher) {
  const [command] = args;
  const commands = {
    async start() {
      await publisher.ensure();
      console.log("misb service is running.");
    },
    async status() {
      const { state, pid } = await publisher.serviceStatus();
      console.log({ ready: `misb service is running (PID ${pid}).`,
        missing: "misb service is not running.",
        other: "The misb service port is occupied by a different or unresponsive service." }[state]);
      return state === "ready" ? 0 : 1;
    },
  };
  if (args.length !== 1 || !Object.hasOwn(commands, command)) throw new Error("Usage: misb service start | status");
  return commands[command]();
}

export function hostCommands({ run = runCommand, publisher = hostPublisher,
  randomId = () => randomBytes(3).toString("hex") } = {}) {
  const passthrough = (command) => (args) => { run(findTool("sbx"), [command, ...args]); };
  return {
    up: (args) => up(args, { run, publisher, randomId }),
    down: (args) => down(args, run),
    ls: passthrough("ls"),
    prune: passthrough("prune"),
    service: (args) => service(args, publisher),
    async ports([machine, id, port, hostPort, ...rest]) {
      const probe = id === "--probe" && port === undefined;
      if (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(machine ?? "") || rest.length ||
          (id !== undefined && !probe && ![port, hostPort].every(p => /^\d{1,5}$/.test(p ?? "")))) {
        throw new Error("Usage: misb ports <machine> [--probe | <sandbox-uuid> <sandbox-port> <host-port>]");
      }
      const args = probe ? { probe } : { id, port: Number(port), hostPort: Number(hostPort) };
      console.log(JSON.stringify(await publisher.machinePorts(machine, args)));
    },
  };
}
