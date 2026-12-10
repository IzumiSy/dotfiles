import { execFile, spawn } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, get } from "node:http";
import { homedir, platform } from "node:os";
import { delimiter, isAbsolute, join, relative, sep } from "node:path";
import { finished } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const host = "127.0.0.1";
const listenPort = 37641;
const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const idPattern = new RegExp(`^${uuid}$`);
const route = new RegExp(`^/v1/(${uuid})/(list|map|unmap|open|exit)$`);
const healthRoute = /^\/health\/([0-9a-f]{64})$/;
const tokenPattern = /^[0-9a-f]{64}$/;
const authorization = /^Bearer ([A-Za-z0-9.-]{2,63})\.([0-9a-f]{64})$/;
const validName = (name) => typeof name === "string" && name.length >= 2 && name.length <= 63 &&
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i.test(name);
const isPort = (port) => Number.isInteger(port) && port > 0 && port <= 65535;
const native = promisify(execFile);
// Do not resolve host executables relative to the project that launched the publisher.
const hostEnv = { ...process.env, PATH: (process.env.PATH ?? "").split(delimiter).filter(isAbsolute).join(delimiter) };
const runHostTool = async (tool, args) => (await native(tool, args, {
  env: hostEnv, cwd: homedir(), timeout: 8000, killSignal: "SIGKILL", maxBuffer: 256 * 1024,
})).stdout;
const runSbx = (args) => runHostTool("sbx", args);
async function runHc(args) {
  try { return await runHostTool("hc", args); }
  catch { throw new Error(`hc machine ${args[1]} failed`); }
}
const stateDir = () => join(isAbsolute(process.env.XDG_STATE_HOME ?? "")
  ? process.env.XDG_STATE_HOME : join(homedir(), ".local", "state"), "misb");
const newToken = () => randomBytes(32).toString("hex");
const equal = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const proof = (key, nonce) => createHmac("sha256", Buffer.from(key, "hex")).update(nonce).digest("hex");
// Health proofs start with a fixed prefix; sandbox MACs start with a UUID.
const healthProof = (key, nonce, pid) => proof(key, `health:${nonce}:${pid}`);
const sandboxMac = (key, id, name) => proof(key, `${id}:${name}`);
const matchesProof = (actual, expected) => typeof actual === "string" && tokenPattern.test(actual) && equal(actual, expected);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function checkPrivate(info, mode, kind) {
  if (!info[kind]() || (info.mode & 0o777) !== mode || info.uid !== process.getuid()) {
    throw new Error("misb state must be private and owned by the current user");
  }
}

export function prepareState(state = stateDir()) {
  mkdirSync(state, { recursive: true, mode: 0o700 });
  checkPrivate(lstatSync(state), 0o700, "isDirectory");
  return state;
}

export function checkWorkspace(workspace, state = stateDir()) {
  prepareState(state);
  const path = relative(realpathSync(workspace), realpathSync(state));
  if (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`)) {
    throw new Error("Workspace must not expose host misb state to the sandbox");
  }
}

function readPrivate(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    checkPrivate(info, 0o600, "isFile");
    if (info.size > 4096) throw new Error("Invalid misb state file");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function ensurePrivate(file, contents) {
  try {
    return readPrivate(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  // Link a complete file into place so concurrent callers agree on the key.
  const staging = `${file}.${newToken()}`;
  writeFileSync(staging, contents, { flag: "wx", mode: 0o600 });
  try {
    linkSync(staging, file);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  } finally {
    unlinkSync(staging);
  }
  return readPrivate(file);
}

function signingKey(state, { readOnly = false } = {}) {
  const path = join(state, "publisher.key");
  const key = readOnly ? readPrivate(path) : ensurePrivate(path, newToken());
  if (!tokenPattern.test(key)) throw new Error("Invalid port-publisher signing key");
  return key;
}

async function sbx(run, args) {
  try {
    return await run(args);
  } catch {
    throw new HttpError(502, `sbx ${args[0] === "--no-input" ? args[2] : args[0]} failed`);
  }
}

async function runningSandbox(run, name) {
  const info = JSON.parse(await sbx(run, ["inspect", name, "--json"]));
  if (info?.name !== name || typeof info.id !== "string" || !idPattern.test(info.id) || info.state !== "running") {
    throw new HttpError(409, "Sandbox is not running or has been replaced");
  }
  return info.id;
}

async function checkSandbox(run, { id, name }) {
  if (await runningSandbox(run, name) !== id) {
    throw new HttpError(409, "Sandbox is not running or has been replaced");
  }
}

export function parseMachineList(output) {
  const machines = JSON.parse(output)?.machines;
  if (!Array.isArray(machines) || machines.some((m) => typeof m?.name !== "string" ||
      !/^[a-z0-9][a-z0-9._-]{0,31}$/.test(m.name) || typeof m.target !== "string")) {
    throw new Error("Invalid hc machine list.");
  }
  return machines;
}

export async function stopSandbox(name, { hc, stop, verify = () => {} }) {
  const profiles = parseMachineList(await hc(["machine", "ls", "--json"]))
    .filter((machine) => !machine.via && machine.target === `${name}.sbx`);
  for (const { name } of profiles) {
    await verify();
    // shortcut: hc can only remove by name; use a stable ID if hc adds support.
    await hc(["machine", "rm", "--", name]);
  }
  await verify();
  await stop();
}

export async function enroll(name, id, { state = stateDir(), run = runSbx } = {}) {
  if (!validName(name) || typeof id !== "string" || !idPattern.test(id)) throw new Error("Expected a sandbox name and UUID");
  await checkSandbox(run, { id, name });
  prepareState(state);
  return { id, token: `${name}.${sandboxMac(signingKey(state), id, name)}` };
}

async function mappings(run, name) {
  const rows = JSON.parse(await sbx(run, ["port", "ls", name, "--json"]));
  if (!Array.isArray(rows)) throw new HttpError(502, "Invalid sbx port list");
  return rows.filter((row) => row?.host_ip === host && (row.protocol === "tcp4" || row.protocol === "tcp") &&
      (row.status === undefined || row.status === "active") && (row.active === undefined || row.active === true) &&
      isPort(row.sandbox_port) && isPort(row.host_port))
    .map(({ sandbox_port: port, host_port: hostPort, protocol }) => ({ port, hostPort, protocol }))
    .sort((a, b) => a.port - b.port || a.hostPort - b.hostPort);
}

const publicMapping = ({ port, hostPort }) => ({ port, hostPort });

async function openBrowser(url) {
  const program = { darwin: "open", linux: "xdg-open" }[platform()];
  if (!program) throw new HttpError(501, "Browser opening is supported on macOS and Linux");
  await new Promise((resolve, reject) => {
    const child = spawn(program, [url], { env: hostEnv, cwd: homedir(), detached: true, stdio: "ignore" });
    child.once("error", () => reject(new HttpError(502, "Cannot start host browser opener")));
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}

async function checkedMappings(run, record) {
  const current = await mappings(run, record.name);
  // Local sbx port commands take a name, not a UUID. Recheck after reads and before writes.
  await checkSandbox(run, record);
  return current;
}

// Host-only entry point: use the local Machine registration, never sandbox credentials.
export async function machinePorts(machine, { probe, id, port, hostPort } = {}, { run = runSbx, hc = runHc, open = openBrowser } = {}) {
  const registration = parseMachineList(await hc(["machine", "ls", "--json"]))
    .find(m => m.name === machine && !m.via && !m.temporary);
  const name = /^(sbx-[a-z0-9-]+-[0-9a-f]{12}-[a-z0-9][a-z0-9-]{0,19})\.sbx$/.exec(registration?.target ?? "")?.[1];
  if (probe) return validName(name);
  if (!validName(name)) {
    if (id !== undefined) throw new Error("This Machine is not a misb Sandbox.");
    return null;
  }
  if (id !== undefined) {
    if (typeof id !== "string" || !idPattern.test(id) || !isPort(port) || !isPort(hostPort)) {
      throw new Error("Expected a sandbox UUID and two valid ports.");
    }
    return handleOperation(run, open, { id, name }, "open", { port, hostPort });
  }
  const sandboxId = await runningSandbox(run, name);
  return { id: sandboxId, mappings: (await checkedMappings(run, { id: sandboxId, name })).map(publicMapping) };
}

async function handleOperation(run, open, record, op, { port, hostPort }) {
  await checkSandbox(run, record);
  const { name } = record;
  const current = await checkedMappings(run, record);
  if (op === "list") return current.map(publicMapping);
  const selected = current.find((item) => item.port === port && (hostPort === null || item.hostPort === hostPort));
  if (op === "map" && selected) return publicMapping(selected);
  if (op !== "map" && !selected) throw new HttpError(404, "No matching active loopback TCP mapping");

  if (op === "map") {
    const spec = hostPort === null ? `${port}/tcp4` : `${host}:${hostPort}:${port}/tcp4`;
    await sbx(run, ["--no-input", "port", "publish", name, spec]);
    const published = (await mappings(run, name))
      .find((item) => item.port === port && (hostPort === null || item.hostPort === hostPort));
    await checkSandbox(run, record);
    if (!published) throw new HttpError(502, "Published loopback mapping not found");
    return publicMapping(published);
  }
  if (op === "unmap") {
    await sbx(run, ["--no-input", "port", "unpublish", name, `${host}:${hostPort}:${port}/${selected.protocol}`]);
  } else {
    await open(`http://${host}:${hostPort}/`);
  }
  return publicMapping(selected);
}

async function readArguments(req, op) {
  if (req.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    throw new HttpError(415, "Expected application/json");
  }
  let length = 0;
  const body = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > 1024) throw new HttpError(413, "Request body too large");
    body.push(chunk);
  }
  let args;
  try {
    args = JSON.parse(Buffer.concat(body).toString("utf8"));
  } catch {
    throw new HttpError(400, "Invalid JSON body");
  }
  if (!args || Array.isArray(args) || typeof args !== "object" ||
      (op === "list" || op === "exit" ? Object.keys(args).length !== 0 :
        Object.keys(args).length !== 2 || !isPort(args.port) ||
        !(isPort(args.hostPort) || op === "map" && args.hostPort === null))) {
    throw new HttpError(400, "Invalid operation arguments");
  }
  return args;
}

function reply(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", Connection: "close" });
  res.end(JSON.stringify(data));
}

export function createPublisher({ state = stateDir(), run = runSbx, hc = runHc, open = openBrowser } = {}) {
  prepareState(state);
  const key = signingKey(state);
  const busy = new Set();
  let nextOpen = 0;
  const openOnce = async (url) => {
    if (Date.now() < nextOpen) throw new HttpError(429, "Browser opener busy; retry shortly");
    nextOpen = Date.now() + 1000;
    await open(url);
  };
  const server = createServer({ headersTimeout: 3000, requestTimeout: 5000, connectionsCheckingInterval: 1000, maxHeaderSize: 4096 },
    async (req, res) => {
      let id;
      try {
        const health = req.url.match(healthRoute);
        if (req.method === "GET" && health) {
          const nonce = health[1];
          return reply(res, 200, { pid: process.pid, proof: healthProof(key, nonce, process.pid) });
        }
        const match = req.url.match(route);
        if (req.method !== "POST" || !match) throw new HttpError(404, "Unknown RPC route");
        const [, name, mac] = req.headers.authorization?.match(authorization) ?? [];
        if (req.headersDistinct.authorization?.length !== 1 || !validName(name) ||
            !equal(mac, sandboxMac(key, match[1], name))) throw new HttpError(401, "Invalid sandbox credential");
        const record = { id: match[1], name };
        if (busy.has(record.id) || busy.size >= 8) throw new HttpError(429, "Port publisher busy; retry shortly");
        id = record.id;
        busy.add(id);
        const operation = match[2];
        const args = await readArguments(req, operation);
        if (operation === "exit") {
          const verify = () => checkSandbox(run, record);
          await verify();
          reply(res, 202, { accepted: true });
          try {
            await finished(res, { cleanup: true });
            // Local sbx stop takes a name; recheck the UUID just before each mutation.
            await stopSandbox(record.name, { hc, verify, stop: () => sbx(run, ["--no-input", "stop", record.name]) });
          } catch (error) {
            console.error(`Could not stop sandbox ${record.name}: ${error.message}`);
          }
        } else {
          reply(res, 200, await handleOperation(run, openOnce, record, operation, args));
        }
      } catch (error) {
        req.resume();
        if (!res.destroyed) {
          const known = error instanceof HttpError;
          reply(res, known ? error.status : 500, { error: known ? error.message : "Port publisher failed" });
        }
      } finally {
        if (id) busy.delete(id);
      }
    });
  server.maxConnections = 32;
  return server;
}

// Prove the listener knows our private key without sending sandbox or health credentials.
export function probe(key, port = listenPort) {
  const nonce = newToken();
  return new Promise((resolve) => {
    const req = get({ host, port, path: `/health/${nonce}`, agent: false }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        text += chunk;
        if (text.length > 256) { resolve({ state: "other" }); req.destroy(); }
      });
      res.on("end", () => {
        let body;
        try { body = JSON.parse(text); } catch { /* not our service */ }
        const pid = body?.pid;
        if (key === undefined || res.statusCode !== 200 || !Number.isSafeInteger(pid) || pid <= 0 ||
            !matchesProof(body.proof, healthProof(key, nonce, pid))) return resolve({ state: "other" });
        resolve({ state: "ready", pid });
      });
      res.on("error", () => resolve({ state: "other" }));
    });
    const deadline = setTimeout(() => { resolve({ state: "other" }); req.destroy(); }, 500);
    req.on("close", () => clearTimeout(deadline));
    req.on("error", (error) => resolve({ state: error.code === "ECONNREFUSED" ? "missing" : "other" }));
  });
}

export function serviceStatus(state = stateDir(), port = listenPort) {
  let key;
  try {
    checkPrivate(lstatSync(state), 0o700, "isDirectory");
    key = signingKey(state, { readOnly: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return probe(key, port);
}

export async function ensure(state = stateDir()) {
  prepareState(state);
  const key = signingKey(state);
  const { state: status } = await probe(key);
  if (status === "ready") return;
  if (status === "other") throw new Error(`Port ${listenPort} is occupied by a different or unresponsive service`);
  const path = join(state, "port-publisher.log");
  const log = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    checkPrivate(fstatSync(log), 0o600, "isFile");
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "serve"], {
        cwd: homedir(), detached: true, stdio: ["ignore", log, log],
      });
      child.once("error", reject);
      child.once("spawn", () => { child.unref(); resolve(); });
    });
  } finally {
    closeSync(log);
  }
  for (let attempt = 0; attempt < 30; attempt++) {
    const { state: status } = await probe(key);
    if (status === "ready") return;
    if (status !== "missing") break;
    await delay(100);
  }
  throw new Error(`Port publisher did not start; see ${path}`);
}

function serve() {
  const server = createPublisher();
  server.on("error", (error) => { console.error(`Port publisher: ${error.code ?? "listen failed"}`); process.exitCode = 1; });
  server.listen(listenPort, host);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [command, ...args] = process.argv.slice(2);
  const handlers = { ensure, serve };
  try {
    if (args.length || !Object.hasOwn(handlers, command)) throw new Error("Usage: node server.mjs ensure | serve");
    await handlers[command]();
  } catch (error) {
    console.error(error instanceof SyntaxError ? "Invalid port-publisher state" : error.message);
    process.exitCode = 1;
  }
}
