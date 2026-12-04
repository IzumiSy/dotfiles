#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { scan } from "./port-listeners.mjs";

const credentialsPath = "/home/agent/.local/state/misb/publisher.json";
const endpoint = "http://host.docker.internal:37641";
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const tokenPattern = /^[0-9a-f]{64}$/;
const commands = ["map", "unmap", "open"];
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
    if (operation !== "list" && !commands.includes(operation)) throw new Error("Unknown port-publisher operation.");
    // Let curl use Docker's proxy environment, but never read user curl config or put the token in argv.
    const response = curl("curl", ["--disable", "--silent", "--connect-timeout", "3", "--max-time", "45",
      "--max-filesize", "32768", "--config", "-", "--header", "Content-Type: application/json",
      "--data-binary", JSON.stringify(args), "--write-out", "\n%{http_code}",
      `${endpoint}/v1/${credential.id}/${operation}`], {
      input: `header = "Authorization: Bearer ${credential.token}"\n`, encoding: "utf8",
      timeout: 46000, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
    });
    if (response.status !== 0 || response.error) {
      throw new Error("Cannot reach the host port-publisher; run misb up on the host and check sandbox network policy.");
    }
    const boundary = response.stdout.lastIndexOf("\n");
    const status = response.stdout.slice(boundary + 1);
    if (status !== "200") {
      throw new Error(({ 401: "Port-publisher authentication failed; run misb up on the host.",
        403: "Port-publisher access denied; check sandbox network policy.",
        404: "The port mapping is no longer active.",
        409: "This sandbox is no longer enrolled; run misb up on the host.",
        429: "Port publisher busy; try again shortly.",
      })[status] ?? "Host port-publisher request failed.");
    }
    let body;
    try { body = JSON.parse(response.stdout.slice(0, boundary)); } catch { /* never echo proxy output */ }
    const valid = operation === "list" ? Array.isArray(body) && body.every(isMapping) :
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

function askHostPort() {
  const line = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  return new Promise((resolve) => {
    line.once("close", () => resolve(null));
    line.once("SIGINT", () => line.close());
    line.question("Host port [Enter: auto]: ", (answer) => { resolve(answer); line.close(); });
  });
}

export async function runCommand(command, {
  rpc = createRpc(), listeners = scan, choose = pick, readHostPort = askHostPort, print = console.log,
} = {}) {
  const rows = new Map();
  if (command === "map") {
    const owners = new Map();
    for (const { port, process, loopback } of await listeners()) {
      if (loopback || !isPort(port)) continue;
      if (!owners.has(port)) owners.set(port, new Set());
      owners.get(port).add(process);
    }
    for (const [port, names] of owners) rows.set(`${port}\t${[...names].join(", ")}`, { port });
    if (!rows.size) throw new Error("No reachable IPv4 TCP listeners; start the service or bind it to 0.0.0.0.");
  } else {
    for (const mapping of await rpc("list")) rows.set(`${mapping.port}\t${urlFor(mapping)}`, mapping);
    if (!rows.size) throw new Error("No active loopback TCP mappings; run misb map first.");
  }
  const choice = await choose({ map: "Port> ", unmap: "Unmap> ", open: "Open> " }[command], [...rows.keys()]);
  if (!choice) return 130;
  const selected = rows.get(choice);
  if (!selected) throw new Error("Select exactly one listed port.");

  const { port } = selected;
  let { hostPort } = selected;
  if (command === "map") {
    const input = await readHostPort();
    if (input === null) return 130;
    hostPort = input === "" ? null : Number(input);
    if (input !== "" && (!/^\d{1,5}$/.test(input) || !isPort(hostPort))) {
      throw new Error("Host port must be an integer from 1 to 65535, or blank for auto.");
    }
  }
  const mapping = await rpc(command, { port, hostPort });
  print(`${{ map: "Mapped", unmap: "Unmapped", open: "Opened" }[command]}: sandbox:${port} → ${urlFor(mapping)}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [command = "help", ...extra] = process.argv.slice(2);
  const usage = "Usage in a sandbox: misb map | unmap | open";
  try {
    if (!extra.length && ["help", "-h", "--help"].includes(command)) console.log(usage);
    else if (extra.length || !commands.includes(command)) throw new Error(usage);
    else if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error("misb port commands require an interactive terminal.");
    else process.exitCode = await runCommand(command);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
