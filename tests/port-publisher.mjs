import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkWorkspace, createPublisher, enroll, machinePorts, probe, serviceStatus } from "../sbx/misb/server.mjs";

const alpha = { id: "00000000-0000-4000-8000-000000000001", name: "sbx-alpha.local", state: "running" };
const beta = { id: "00000000-0000-4000-8000-000000000002", name: "sbx-beta", state: "running" };
const loopback = (port, hostPort, fields = {}) => ({
  sandbox_port: port, host_port: hostPort, host_ip: "127.0.0.1", protocol: "tcp4", ...fields,
});

async function listen(t, server) {
  const started = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await started;
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "misb-publisher-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, "misb");
  const sandboxes = { [alpha.name]: { ...alpha }, [beta.name]: { ...beta } };
  const ports = { [alpha.name]: [], [beta.name]: [] };
  const calls = [];
  const opens = [];
  const machineCalls = [];
  const machines = [];
  const controls = {};
  const run = async (args) => {
    calls.push(args);
    if (args[0] === "inspect") return JSON.stringify(sandboxes[args[1]]);
    if (args[0] === "--no-input" && args[1] === "stop") {
      assert.equal(args.length, 3);
      sandboxes[args[2]].state = "stopped";
      controls.onStop?.(args[2]);
      return "";
    }
    if (args[0] === "port" && args[1] === "ls") {
      await controls.beforeList?.(args[2]);
      return JSON.stringify(ports[args[2]]);
    }
    const [option, command, op, name, spec] = args;
    assert.deepEqual([option, command], ["--no-input", "port"]);
    const [binding, protocol] = spec.split("/");
    const [port, hostPort = 49152, ip] = binding.split(":").reverse();
    assert.ok(!ip || ip === "127.0.0.1");
    if (op === "publish") ports[name].push(loopback(Number(port), Number(hostPort), { protocol }));
    else if (op === "unpublish") ports[name] = ports[name].filter((row) => row.sandbox_port !== Number(port) ||
      row.host_port !== Number(hostPort) || row.protocol !== protocol || row.host_ip !== ip);
    else assert.fail(`Unexpected operation: ${op}`);
    return "";
  };
  const credentials = await enroll(alpha.name, alpha.id, { state, run });
  const second = await enroll(beta.name, beta.id, { state, run });
  const hc = async (args) => {
    machineCalls.push(args);
    if (args[1] === "ls") {
      await controls.beforeMachineList?.();
      return JSON.stringify({ machines });
    }
    assert.deepEqual(args.slice(0, 3), ["machine", "rm", "--"]);
    const index = machines.findIndex(({ name }) => name === args[3]);
    assert.notEqual(index, -1);
    machines.splice(index, 1);
    return "";
  };
  const http = await listen(t, createPublisher({ state, run, hc, open: async (url) => opens.push(url) }));
  return { state, http, run, calls, opens, ports, credentials, second, sandboxes, controls, machineCalls, machines };
}

async function rpc({ http, credentials }, op, data = {}, overrides = {}) {
  const response = await fetch(`http://127.0.0.1:${http}${overrides.path ?? `/v1/${credentials.id}/${op}`}`, {
    method: overrides.method ?? "POST",
    headers: {
      ...(overrides.token === null ? {} : { Authorization: overrides.token ?? `Bearer ${credentials.token}` }),
      "Content-Type": overrides.type ?? "application/json",
    },
    body: overrides.method === "GET" ? undefined : overrides.raw ?? JSON.stringify(data),
  });
  return [response.status, await response.json()];
}

const mutations = (calls) => calls.filter(([first]) => first === "--no-input");

test("the Ports pane sees and opens only the selected Machine's current loopback mapping", async (t) => {
  const f = await fixture(t);
  const name = "sbx-project-123456abcdef-demo";
  f.sandboxes[name] = { ...alpha, name };
  f.ports[name] = [loopback(3000, 53000), loopback(3001, 53001, { host_ip: "0.0.0.0" })];
  const registration = { name: "sandbox", target: `${name}.sbx` };
  const deps = { run: f.run, open: async url => f.opens.push(url), hc: async () => JSON.stringify({ machines: [
    registration, { name: "proxy", target: `${name}.sbx`, via: "server" },
    { name: "remote", target: "server" }, { name: "temp", target: `${name}.sbx`, temporary: true },
  ] }) };
  f.calls.length = 0;
  assert.equal(await machinePorts("sandbox", { probe: true }, deps), true);
  for (const other of ["proxy", "remote", "temp", "missing"]) {
    assert.equal(await machinePorts(other, { probe: true }, deps), false);
    assert.equal(await machinePorts(other, {}, deps), null);
  }
  assert.deepEqual(f.calls, []);
  const data = await machinePorts("sandbox", {}, deps);
  assert.deepEqual(data, { id: alpha.id, mappings: [{ port: 3000, hostPort: 53000 }] });
  assert.deepEqual(await machinePorts("sandbox", { id: data.id, ...data.mappings[0] }, deps), data.mappings[0]);
  assert.deepEqual(f.opens, ["http://127.0.0.1:53000/"]);
  await assert.rejects(machinePorts("sandbox", { id: data.id, port: 3001, hostPort: 53001 }, deps), /No matching/);
  f.sandboxes[name].id = beta.id;
  await assert.rejects(machinePorts("sandbox", { id: data.id, ...data.mappings[0] }, deps), /replaced/);
  assert.equal(f.opens.length, 1);
  assert.deepEqual(mutations(f.calls), []);
});

test("a workspace must not include host misb state, including through a symlink", async (t) => {
  const f = await fixture(t);
  const root = join(f.state, "..");
  const project = join(root, "project");
  await mkdir(project);
  const alias = join(root, "alias");
  await symlink(root, alias);
  assert.doesNotThrow(() => checkWorkspace(project, f.state));
  for (const workspace of [f.state, root, alias]) {
    assert.throws(() => checkWorkspace(workspace, f.state), /must not expose host misb state/);
  }
});

test("enrollment uses one private signing key without writing per-sandbox files", async (t) => {
  const f = await fixture(t);
  assert.match(f.credentials.token, /^sbx-alpha\.local\.[0-9a-f]{64}$/);
  assert.notEqual(f.credentials.token, f.second.token);
  const file = join(f.state, "publisher.key");
  assert.deepEqual(await readdir(f.state), ["publisher.key"]);
  assert.equal((await lstat(f.state)).mode & 0o777, 0o700);
  assert.equal((await lstat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await Promise.all(Array.from({ length: 4 }, () => enroll(alpha.name, alpha.id, f))),
    Array(4).fill(f.credentials));
  await assert.rejects(enroll("--help", alpha.id, f), /sandbox name and UUID/);
  await assert.rejects(enroll(alpha.name, beta.id, f), /replaced/);
  await chmod(file, 0o644);
  assert.throws(() => createPublisher(f), /private/);
  await rm(file);
  await writeFile(join(f.state, "other.key"), "b".repeat(64), { mode: 0o600 });
  await symlink("other.key", file);
  await assert.rejects(enroll(alpha.name, alpha.id, f));
  assert.throws(() => createPublisher(f));
});

test("signed tokens survive a publisher restart but not a change of key", async (t) => {
  const f = await fixture(t);
  const http = await listen(t, createPublisher(f));
  assert.deepEqual(await rpc({ ...f, http }, "list"), [200, []]);
  await writeFile(join(f.state, "publisher.key"), "a".repeat(64));
  const rotated = await listen(t, createPublisher(f));
  assert.equal((await rpc({ ...f, http: rotated }, "list"))[0], 401);
  const credentials = await enroll(alpha.name, alpha.id, f);
  assert.deepEqual(await rpc({ http: rotated, credentials }, "list"), [200, []]);
});

test("RPC rejects absent/wrong/cross-sandbox credentials and hostile request arguments before invoking sbx", async (t) => {
  const f = await fixture(t);
  f.calls.length = 0;
  const forgedName = f.credentials.token.replace(alpha.name, beta.name);
  const health = await fetch(`http://127.0.0.1:${f.http}/health/${"a".repeat(64)}`).then((res) => res.json());
  for (const token of [null, "Bearer invalid", `bearer ${f.credentials.token}`, `Bearer ${f.second.token}`,
    `Bearer ${forgedName}`, `Bearer ${alpha.name}.${health.proof}`]) {
    assert.equal((await rpc(f, "list", {}, { token }))[0], 401);
  }
  assert.equal((await rpc(f, "list", {}, { path: `/v1/${beta.id}/list` }))[0], 401);
  assert.equal((await rpc(f, "exit", {}, { path: `/v1/${beta.id}/exit` }))[0], 401);
  assert.equal((await rpc(f, "exit", { name: beta.name }))[0], 400);
  assert.deepEqual(f.machineCalls, []);
  assert.equal((await rpc(f, "list", {}, { path: "/v1/../list" }))[0], 404);
  assert.equal((await rpc(f, "map", {}, { method: "GET" }))[0], 404);
  assert.equal((await rpc(f, "list", {}, { type: "text/plain" }))[0], 415);
  assert.equal((await rpc(f, "list", {}, { raw: "{" }))[0], 400);
  assert.equal((await rpc(f, "list", {}, { raw: JSON.stringify("x".repeat(1024)) }))[0], 413);
  for (const data of [{}, { port: "3000", hostPort: null }, { port: 0, hostPort: 80 }, { port: 3000, hostPort: 65536 },
    { port: 3.14, hostPort: 80 }, { port: 3000, hostPort: 80, name: beta.name }, { port: 3000, hostPort: 80, host: "0.0.0.0" }]) {
    assert.equal((await rpc(f, "map", data))[0], 400);
  }
  assert.equal((await rpc(f, "open", { port: 3000, hostPort: null }))[0], 400);
  assert.equal((await rpc(f, "open", { port: 3000, hostPort: 80, url: "file:///etc/passwd" }))[0], 400);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.opens, []);
});

test("list, map, unmap and open use only the enrolled sandbox and exact active loopback TCP mappings", async (t) => {
  const f = await fixture(t);
  f.ports[alpha.name] = [
    loopback(3000, 8000, { status: "active" }),
    loopback(3000, 8001, { status: "inactive" }),
    loopback(3000, 8002, { host_ip: "0.0.0.0" }),
    loopback(3000, 8003, { protocol: "udp4" }),
    loopback(3000, 8004, { active: false }),
    loopback(3000, 8005, { protocol: "tcp6", host_ip: "::1" }),
    loopback(3000, 8006, { protocol: "tcp" }),
  ];
  f.ports[beta.name] = [loopback(3000, 9000)];
  assert.deepEqual(await rpc(f, "list"), [200, [{ port: 3000, hostPort: 8000 }, { port: 3000, hostPort: 8006 }]]);
  assert.deepEqual(await rpc(f, "map", { port: 3000, hostPort: null }), [200, { port: 3000, hostPort: 8000 }]);
  for (const hostPort of [8001, 8002, 8003, 8004, 8005, 9000]) {
    assert.equal((await rpc(f, "open", { port: 3000, hostPort }))[0], 404);
    assert.equal((await rpc(f, "unmap", { port: 3000, hostPort }))[0], 404);
  }
  assert.deepEqual(mutations(f.calls), []);
  assert.deepEqual(f.opens, []);
  assert.deepEqual(await rpc(f, "open", { port: 3000, hostPort: 8000 }), [200, { port: 3000, hostPort: 8000 }]);
  assert.deepEqual(f.opens, ["http://127.0.0.1:8000/"]);
  assert.deepEqual(await rpc(f, "map", { port: 4000, hostPort: null }), [200, { port: 4000, hostPort: 49152 }]);
  assert.deepEqual(await rpc(f, "map", { port: 4000, hostPort: 8765 }), [200, { port: 4000, hostPort: 8765 }]);
  assert.deepEqual(await rpc(f, "unmap", { port: 3000, hostPort: 8006 }), [200, { port: 3000, hostPort: 8006 }]);
  assert.deepEqual(mutations(f.calls), [
    ["--no-input", "port", "publish", alpha.name, "4000/tcp4"],
    ["--no-input", "port", "publish", alpha.name, "127.0.0.1:8765:4000/tcp4"],
    ["--no-input", "port", "unpublish", alpha.name, "127.0.0.1:8006:3000/tcp"],
  ]);
  assert.ok(f.ports[alpha.name].some((row) => row.host_port === 8000));
  assert.deepEqual(f.ports[beta.name], [loopback(3000, 9000)]);
});

test("an enrollment cannot act on a stopped or replacement sandbox with the same name", async (t) => {
  const f = await fixture(t);
  f.sandboxes[alpha.name].state = "stopped";
  assert.equal((await rpc(f, "map", { port: 3000, hostPort: null }))[0], 409);
  assert.equal((await rpc(f, "exit"))[0], 409);
  f.sandboxes[alpha.name] = { ...alpha, id: beta.id };
  assert.equal((await rpc(f, "list"))[0], 409);
  assert.equal((await rpc(f, "exit"))[0], 409);
  assert.deepEqual(f.machineCalls, []);
  assert.ok(!f.calls.some(([command]) => command !== "inspect"));

  f.sandboxes[alpha.name] = { ...alpha };
  f.controls.beforeList = () => { f.sandboxes[alpha.name].id = beta.id; };
  assert.equal((await rpc(f, "map", { port: 3000, hostPort: null }))[0], 409);
  assert.deepEqual(mutations(f.calls), []);
});

test("a sandbox cannot overlap its own RPCs but does not block a different sandbox", async (t) => {
  const f = await fixture(t);
  let entered, resume;
  const starting = new Promise((resolve) => { entered = resolve; });
  const wait = new Promise((resolve) => { resume = resolve; });
  f.controls.beforeList = async (name) => {
    if (name === alpha.name) { entered(); await wait; }
  };
  const pending = rpc(f, "list");
  try {
    await Promise.race([starting, pending.then(() => assert.fail("RPC did not reach the stubbed port list"))]);
    assert.equal((await rpc(f, "map", { port: 3000, hostPort: null }))[0], 429);
    assert.deepEqual(await rpc({ ...f, credentials: f.second }, "list"), [200, []]);
  } finally {
    resume();
  }
  assert.deepEqual(await pending, [200, []]);
  assert.deepEqual(mutations(f.calls), []);
});

test("exit acknowledges first, then unregisters and stops only the enrolled sandbox", { timeout: 5000 }, async (t) => {
  const f = await fixture(t);
  const own = { name: "alpha", target: `${alpha.name}.sbx` };
  const other = { name: "beta", target: `${beta.name}.sbx` };
  f.machines.push(own, other);
  let resume;
  f.controls.beforeMachineList = () => new Promise((resolve) => { resume = resolve; });
  const stopped = new Promise((resolve) => { f.controls.onStop = resolve; });
  try {
    assert.deepEqual(await rpc(f, "exit"), [202, { accepted: true }]);
    assert.equal(f.sandboxes[alpha.name].state, "running");
    assert.equal((await rpc(f, "exit"))[0], 429);
  } finally {
    resume?.();
  }
  assert.equal(await stopped, alpha.name);
  assert.deepEqual(f.machineCalls, [["machine", "ls", "--json"], ["machine", "rm", "--", own.name]]);
  assert.deepEqual(f.machines, [other]);
  assert.deepEqual(mutations(f.calls), [["--no-input", "stop", alpha.name]]);
  assert.equal(f.sandboxes[beta.name].state, "running");
});

test("exit rechecks the UUID after accepting the request and before removing a profile", { timeout: 3000 }, async (t) => {
  const f = await fixture(t);
  f.machines.push({ name: "alpha", target: `${alpha.name}.sbx` });
  f.controls.beforeMachineList = () => { f.sandboxes[alpha.name].id = beta.id; };
  const failed = new Promise((resolve) => t.mock.method(console, "error", resolve));
  assert.deepEqual(await rpc(f, "exit"), [202, { accepted: true }]);
  assert.match(await failed, /replaced/);
  assert.deepEqual(f.machineCalls, [["machine", "ls", "--json"]]);
  assert.deepEqual(mutations(f.calls), []);
});

test("health checks distinguish this publisher from an unrelated localhost listener", async (t) => {
  const f = await fixture(t);
  const key = await readFile(join(f.state, "publisher.key"), "utf8");
  assert.deepEqual(await probe(key, f.http), { state: "ready", pid: process.pid });
  assert.deepEqual(await serviceStatus(f.state, f.http), { state: "ready", pid: process.pid });
  assert.deepEqual(await probe("a".repeat(64), f.http), { state: "other" });
  let received;
  const other = await listen(t, createServer((req, res) => {
    received = req.headers;
    res.end(JSON.stringify({ proof: "a".repeat(64) }));
  }));
  assert.deepEqual(await serviceStatus(f.state, other), { state: "other" });
  assert.equal(received.authorization, undefined);
});

test("service status rejects an unsigned or tampered PID", async (t) => {
  const f = await fixture(t);
  const key = Buffer.from(await readFile(join(f.state, "publisher.key"), "utf8"), "hex");
  let proof;
  const port = await listen(t, createServer((req, res) => {
    const nonce = req.url.split("/").at(-1);
    res.end(JSON.stringify({ pid: 1234, proof: proof?.(nonce) }));
  }));
  assert.deepEqual(await serviceStatus(f.state, port), { state: "other" });
  proof = (nonce) => createHmac("sha256", key).update(`health:${nonce}:4321`).digest("hex");
  assert.deepEqual(await serviceStatus(f.state, port), { state: "other" });
});

test("service status does not create state and treats an unverified listener as occupied", async (t) => {
  const f = await fixture(t);
  const absentState = join(f.state, "absent");
  assert.deepEqual(await serviceStatus(absentState, f.http), { state: "other" });
  await assert.rejects(lstat(absentState), { code: "ENOENT" });

  const unused = createServer();
  unused.listen(0, "127.0.0.1");
  await once(unused, "listening");
  const port = unused.address().port;
  await new Promise((resolve) => unused.close(resolve));
  assert.deepEqual(await serviceStatus(absentState, port), { state: "missing" });
  await assert.rejects(lstat(absentState), { code: "ENOENT" });
});
