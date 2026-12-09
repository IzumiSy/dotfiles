import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { listeningPorts, scan } from "./port-listeners.mjs";

const credentialsPath = "/home/agent/.local/state/misb/publisher.json";
const endpoint = "http://host.docker.internal:37641";
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const tokenPattern = /^[A-Za-z0-9.-]{2,63}\.[0-9a-f]{64}$/;
const isPort = (port) => Number.isInteger(port) && port > 0 && port <= 65535;
const isMapping = (value) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === 2 && isPort(value.port) && isPort(value.hostPort);
const urlFor = ({ hostPort }) => `http://127.0.0.1:${hostPort}/`;

export function createRpc({ read = () => readFileSync(credentialsPath, "utf8"), curl = spawnSync } = {}) {
  return (operation, args = {}) => {
    let credential;
    try { credential = JSON.parse(read()); } catch { /* missing, unreadable, or invalid */ }
    if (typeof credential?.id !== "string" || !idPattern.test(credential.id) ||
        typeof credential.token !== "string" || !tokenPattern.test(credential.token)) {
      throw new Error("Missing or invalid port-publisher credentials; run misb up on the host.");
    }
    if (operation !== "list" && (typeof operation !== "string" || !Object.hasOwn(sandboxCommands, operation))) {
      throw new Error("Unknown port-publisher operation.");
    }
    // Let curl use Docker's proxy environment, but never read user curl config or put the token in argv.
    const response = curl("curl", ["--disable", "--silent", "--connect-timeout", "3", "--max-time", "45",
      "--max-filesize", "32768", "--config", "-", "--header", "Content-Type: application/json",
      "--data-binary", JSON.stringify(args), "--write-out", "\n%{http_code}",
      `${endpoint}/v1/${credential.id}/${operation}`], {
      input: `header = "Authorization: Bearer ${credential.token}"\n`, encoding: "utf8",
      timeout: 46000, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
    });
    if (response.status !== 0 || response.error) {
      throw new Error("Cannot reach the host port-publisher; run misb service start on the host and check sandbox network policy.");
    }
    const boundary = response.stdout.lastIndexOf("\n");
    const status = response.stdout.slice(boundary + 1);
    if (status !== (operation === "exit" ? "202" : "200")) {
      throw new Error(({ 401: "Port-publisher authentication failed; run misb up on the host.",
        403: "Port-publisher access denied; check sandbox network policy.",
        404: "No matching port mapping or operation.",
        409: "This sandbox is no longer enrolled; run misb up on the host.",
        429: "Port publisher busy; try again shortly.",
      })[status] ?? "Host port-publisher request failed.");
    }
    let body;
    try { body = JSON.parse(response.stdout.slice(0, boundary)); } catch { /* never echo proxy output */ }
    const valid = operation === "exit" ? body?.accepted === true && Object.keys(body).length === 1 :
      operation === "list" ? Array.isArray(body) && body.every(isMapping) :
        isMapping(body) && body.port === args.port && (args.hostPort === null || body.hostPort === args.hostPort);
    if (!valid) throw new Error("Invalid response from the host port-publisher; check sandbox network policy and host service.");
    return body;
  };
}

function pick(prompt, rows) {
  const result = spawnSync("peco", ["--prompt", prompt, "--on-cancel", "error"], {
    input: `${rows.join("\n")}\n`, stdio: ["pipe", "pipe", "inherit"], encoding: "utf8",
  });
  if (result.error) throw new Error("Could not start peco.");
  return result.status === 0 ? result.stdout.replace(/\r?\n$/, "") : null;
}

function ask(prompt) {
  const line = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  return new Promise((resolve) => {
    line.once("close", () => resolve(null));
    line.once("SIGINT", () => line.close());
    line.question(prompt, (answer) => { resolve(answer); line.close(); });
  });
}

async function selectPort(choose, prompt, rows) {
  const choice = await choose(prompt, [...rows.keys()]);
  if (!choice) return null;
  if (!rows.has(choice)) throw new Error("Select exactly one listed port.");
  return rows.get(choice);
}

async function mapPort({ rpc, listeners, choose, ask, print }) {
  const owners = new Map();
  for (const { port, process, loopback } of await listeners()) {
    if (loopback || !isPort(port)) continue;
    if (!owners.has(port)) owners.set(port, new Set());
    owners.get(port).add(process);
  }
  if (!owners.size) throw new Error("No reachable IPv4 TCP listeners; start the service or bind it to 0.0.0.0.");
  const rows = new Map([...owners].map(([port, names]) => [`${port}\t${[...names].join(", ")}`, port]));
  const port = await selectPort(choose, "Port> ", rows);
  if (port === null) return 130;

  const input = await ask("Host port [Enter: auto]: ");
  if (input === null) return 130;
  const hostPort = input === "" ? null : Number(input);
  if (input !== "" && (!/^\d{1,5}$/.test(input) || !isPort(hostPort))) {
    throw new Error("Host port must be an integer from 1 to 65535, or blank for auto.");
  }
  const mapping = await rpc("map", { port, hostPort });
  print(`Mapped: sandbox:${port} → ${urlFor(mapping)}`);
  return 0;
}

async function useMapping(operation, prompt, verb, io) {
  const { rpc, choose, ask, print, listeningPorts } = io;
  const apply = async ({ port, hostPort }) => {
    const mapping = await rpc(operation, { port, hostPort });
    print(`${verb}: sandbox:${port} → ${urlFor(mapping)}`);
  };
  const mappings = await rpc("list");
  const ports = operation === "unmap" && mappings.length ? await listeningPorts() : null;
  const rows = new Map();
  for (const mapping of mappings) {
    if (ports && !ports.has(mapping.port)) await apply(mapping);
    else rows.set(`${mapping.port}\t${urlFor(mapping)}`, mapping);
  }
  if (!rows.size) {
    if (mappings.length) return 0;
    if (operation !== "open") throw new Error("No active loopback TCP mappings; run misb map first.");
    const answer = await ask("No active loopback TCP mappings. Run misb map? [y/N] ");
    if (answer === null) return 130;
    return /^y(es)?$/i.test(answer.trim()) ? mapPort(io) : 0;
  }
  const selected = await selectPort(choose, prompt, rows);
  if (selected === null) return 130;

  await apply(selected);
  return 0;
}

export const sandboxCommands = Object.freeze({
  map: mapPort,
  unmap: (io) => useMapping("unmap", "Unmap> ", "Unmapped", io),
  open: (io) => useMapping("open", "Open> ", "Opened", io),
  exit: async ({ rpc, print }) => {
    await rpc("exit");
    print("Sandbox stop requested.");
    return 0;
  },
});

export function clientCommands(usage) {
  const commands = Object.fromEntries(Object.entries(sandboxCommands).map(([name, handler]) => [name, (args) => {
    if (args.length) throw new Error(usage);
    if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error("misb sandbox commands require an interactive terminal.");
    return handler({ rpc: createRpc(), listeners: scan, listeningPorts, choose: pick, ask, print: console.log });
  }]));
  commands.loopback = async ([action, ...rest]) => {
    if (rest.length || (action !== "status" && action !== "start")) {
      throw new Error("Usage: misb loopback status | start");
    }
    const { loopbackCommand } = await import("/opt/loopback-proxy.mjs").catch((error) => {
      throw Object.assign(new Error(`Cannot load loopback-proxy: ${error.message}`), { exitCode: 2 });
    });
    return loopbackCommand(action);
  };
  return commands;
}
