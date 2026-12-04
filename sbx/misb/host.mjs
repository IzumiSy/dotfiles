import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import * as hostPublisher from "./server.mjs";

const kit = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const namePattern = /^[a-z0-9][a-z0-9.-]{0,62}$/i;
const piArgs = ["auth", "print-bearer-token", "--provider", "github-copilot", "--min-expiry", "5m"];
const withoutNewline = (text) => text.replace(/\n+$/, "");
const quote = (arg) => `'${arg.replaceAll("'", "'\\''")}'`;

// The token is passed via stdin and never appears in sbx's arguments.
const saveCredential = `
set -eu
umask 077
dir=/home/agent/.local/state/misb
mkdir -p "$dir"
chmod 700 "$dir"
tmp=$(mktemp "$dir/.publisher.XXXXXXXX")
trap 'rm -f -- "$tmp"' EXIT
cat > "$tmp"
jq -es --arg id "$1" 'length == 1 and (.[0] | .id == $id and
  (.token | type == "string" and test("^[0-9a-f]{64}$")))' "$tmp" >/dev/null
chmod 600 "$tmp"
mv -f -- "$tmp" "$dir/publisher.json"
`;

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

function runCommand(program, args, { capture, quiet, silent, input, env } = {}) {
  const result = spawnSync(program, args, {
    encoding: "utf8", env, input,
    stdio: [input === undefined ? "inherit" : "pipe", capture ? "pipe" : quiet ? "ignore" : "inherit",
      silent ? "ignore" : "inherit"],
  });
  if (result.error) throw new Error(`Could not run ${basename(program)}: ${result.error.code ?? "spawn failed"}`);
  if (result.status !== 0) {
    if (result.status === null) throw new Error(`${basename(program)} was interrupted by ${result.signal}.`);
    throw Object.assign(new Error(), { exitCode: result.status });
  }
  return result.stdout ?? "";
}

function listMachines(herdr, run) {
  const machines = JSON.parse(run(herdr, ["machine", "list", "--json"], { capture: true }));
  if (!Array.isArray(machines)) throw new Error("Invalid Herdr machine list.");
  return machines;
}

async function up(args, { run, publisher, randomId }) {
  const [id] = args;
  if (args.length > 1 || (id !== undefined && !/^[a-z0-9][a-z0-9-]{0,19}$/.test(id))) {
    throw new Error("Usage: misb up [id] (1–20 lowercase letters, digits, or internal hyphens)");
  }
  const git = findTool("git");
  const sbx = findTool("sbx");
  const herdr = findTool("herdr");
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
  // sbx executes this string via a shell. Only quote paths and fixed arguments, never the token.
  const copilot = ["env", `HOME=${home}`, `PATH=${process.env.PATH ?? ""}`, `PI_CODING_AGENT_DIR=${piDir}`,
    pi, ...piArgs].map(quote).join(" ");
  run(sbx, ["secret", "set", "github", "--sandbox", name, "--force", "--command", "gh auth token", "--refresh", "on-demand"], { quiet: true });
  run(sbx, ["secret", "set", "pi-copilot", "--sandbox", name, "--force", "--command", copilot, "--refresh", "1m"], { quiet: true });

  run(sbx, ["create", "--clone", "--name", name, kit, workspace,
    "--kit-arg", `copilot_host=${copilotHost}`, "--env", `PI_COPILOT_BASE_URL=https://${copilotHost}`]);
  run(sbx, ["exec", "--no-progress", "--user", "agent", name, "/bin/bash", "/tmp/entrypoint.sh", "-c", ":"],
    { capture: true });
  run(sbx, ["run", "-d", "--name", name], { quiet: true });

  const info = JSON.parse(run(sbx, ["inspect", name, "--json"], { capture: true }));
  if (info?.name !== name || !Array.isArray(info.kits) || info.kits.length !== 1 || info.kits[0] !== kit ||
      typeof info.id !== "string" || !uuid.test(info.id)) {
    throw new Error("Cannot verify the newly created sandbox.");
  }
  await publisher.ensure();
  const enrollment = await publisher.enroll(name, info.id);
  run(sbx, ["exec", "-i", name, "sh", "-c", saveCredential, "sh", info.id], { input: JSON.stringify(enrollment) });

  const target = `${name}.sbx`;
  const machines = listMachines(herdr, run);
  if (machines.some((machine) => machine?.target === target && machine.session === "default")) {
    console.log(`Sandbox ${name} is already registered with Herdr.`);
  } else {
    if (machines.some((machine) => machine?.label === label)) label = name;
    run(herdr, ["machine", "add", target, "--label", label, "--remote-session", "default"]);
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
  const herdr = findTool("herdr");
  const profiles = listMachines(herdr, run).filter((machine) => machine?.target === `${selected}.sbx`);
  if (profiles.some(({ id }) => typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id))) {
    throw new Error("Invalid Herdr machine profile ID.");
  }
  for (const { id } of profiles) run(herdr, ["machine", "remove", id]);
  // shortcut: Herdr 0.9.5 polls the catalog each second; use a disconnect acknowledgement if one becomes available.
  if (profiles.length) await delay(1250);
  run(sbx, ["stop", selected]);
}

export function hostCommands({ run = runCommand, publisher = hostPublisher,
  randomId = () => randomBytes(3).toString("hex") } = {}) {
  const passthrough = (command) => (args) => { run(findTool("sbx"), [command, ...args]); };
  return {
    up: (args) => up(args, { run, publisher, randomId }),
    down: (args) => down(args, run),
    ls: passthrough("ls"),
    prune: passthrough("prune"),
  };
}
