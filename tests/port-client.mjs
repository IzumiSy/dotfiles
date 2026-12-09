import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRpc, sandboxCommands } from "../sbx/misb/client.mjs";

const id = "7cdfd055-a46a-4872-9e7c-03390d414986";
const token = `sbx-test.local.${"ab".repeat(32)}`;
const credential = JSON.stringify({ id, token });
const mapping = { port: 3000, hostPort: 49152 };
const response = (body, status = 200) => ({ status: 0, stdout: `${JSON.stringify(body)}\n${status}` });

function mockedRpc(curl) {
  return createRpc({ read: () => credential, curl });
}

test("RPC sends strict sandbox credentials via stdin and does not follow redirects", () => {
  const rpc = mockedRpc((binary, args, options) => {
    assert.equal(binary, "curl");
    assert.equal(args[0], "--disable");
    assert.equal(args.at(-1), `http://host.docker.internal:37641/v1/${id}/map`);
    assert.equal(args[args.indexOf("--config") + 1], "-");
    assert.deepEqual(JSON.parse(args[args.indexOf("--data-binary") + 1]), { port: 3000, hostPort: null });
    assert.ok(!args.join(" ").includes(token));
    assert.ok(!args.includes("--location") && !args.includes("-L"));
    assert.equal(options.input, `header = "Authorization: Bearer ${token}"\n`);
    assert.ok(options.timeout > 0);
    return response(mapping);
  });
  assert.deepEqual(rpc("map", { port: 3000, hostPort: null }), mapping);
});

test("RPC refuses malformed credentials before running curl and sanitizes errors", () => {
  for (const data of ["not JSON", "null", JSON.stringify({ id, token: `${token}\nheader = 'bad'` }),
    JSON.stringify({ id, token: "ab".repeat(32) }), JSON.stringify({ id: "../../unexpected", token })]) {
    const rpc = createRpc({ read: () => data, curl: () => assert.fail("curl started") });
    assert.throws(() => rpc("list"), /credentials; run misb up on the host/);
  }
  for (const [result, message] of [
    [response({ error: token }, 401), /authentication failed/],
    [response({ error: token }, 403), /network policy/],
    [response({ error: token }, 302), /request failed/],
    [{ status: 22, stderr: token }, /misb service start/],
    [{ status: 0, stdout: `proxy response ${token}\n200` }, /Invalid response/],
  ]) {
    assert.throws(() => mockedRpc(() => result)("list"), (error) => {
      assert.doesNotMatch(error.message, new RegExp(token));
      assert.match(error.message, message);
      return true;
    });
  }
});

test("RPC validates operations, returned ports, and mutation identity", () => {
  for (const operation of ["constructor", "serve", "loopback", ["map"]]) {
    assert.throws(() => mockedRpc(() => assert.fail("curl started"))(operation), /Unknown port-publisher operation/);
  }
  for (const item of [{ ...mapping, hostPort: 0 }, { ...mapping, port: "3000" },
    { ...mapping, url: "https://outside.invalid" }]) {
    assert.throws(() => mockedRpc(() => response([item]))("list"), /Invalid response/);
  }
  assert.deepEqual(mockedRpc(() => response([mapping]))("list"), [mapping]);
  assert.throws(() => mockedRpc(() => response({ ...mapping, port: 4000 }))("open", mapping), /Invalid response/);
  assert.throws(() => mockedRpc(() => response({ ...mapping, hostPort: 4000 }))("unmap", mapping), /Invalid response/);
});

const reachable = { port: 3000, process: "node", loopback: false };
const loopback = { port: 9000, process: "private", loopback: true };

test("map groups reachable listeners and accepts blank and explicit numeric host ports", async () => {
  for (const [input, hostPort] of [["", null], ["09090", 9090]]) {
    const calls = [];
    const messages = [];
    const status = await sandboxCommands.map({
      listeners: async () => [loopback, reachable, { ...reachable, process: "worker" }, reachable],
      choose: (prompt, rows) => {
        assert.equal(prompt, "Port> ");
        assert.deepEqual(rows, ["3000\tnode, worker"]);
        return rows[0];
      },
      ask: (prompt) => {
        assert.equal(prompt, "Host port [Enter: auto]: ");
        return input;
      },
      rpc: (...args) => { calls.push(args); return { ...mapping, hostPort: hostPort ?? mapping.hostPort }; },
      print: (message) => messages.push(message),
    });
    assert.equal(status, 0);
    assert.deepEqual(calls, [["map", { port: 3000, hostPort }]]);
    assert.equal(messages[0], `Mapped: sandbox:3000 → http://127.0.0.1:${hostPort ?? mapping.hostPort}/`);
  }
});

test("map never calls RPC for unavailable, forged, cancelled or malformed selections", async () => {
  const never = () => assert.fail("unexpected action");
  const opts = { listeners: () => [reachable], choose: (_prompt, rows) => rows[0], rpc: never };
  await assert.rejects(sandboxCommands.map({ ...opts, listeners: () => [loopback], choose: never }), /No reachable/);
  await assert.rejects(sandboxCommands.map({ ...opts, choose: () => "9000\tprivate", ask: never }), /listed port/);
  assert.equal(await sandboxCommands.map({ ...opts, choose: () => null, ask: never }), 130);
  assert.equal(await sandboxCommands.map({ ...opts, ask: () => null }), 130);
  for (const input of ["0", "65536", "-1", "1e3", "1/udp"]) {
    await assert.rejects(sandboxCommands.map({ ...opts, ask: () => input }), /integer from 1 to 65535/);
  }
});

test("open and unmap pass exactly the selected mapping; cancelling does not remove listening ports", async () => {
  for (const [command, prompt, verb] of [["open", "Open> ", "Opened"], ["unmap", "Unmap> ", "Unmapped"]]) {
    const handler = sandboxCommands[command];
    const calls = [];
    const messages = [];
    const second = { port: 3000, hostPort: 50001 };
    const rpc = (...args) => {
      calls.push(args);
      return args[0] === "list" ? [mapping, second] : second;
    };
    const opts = { rpc, listeningPorts: () => {
      assert.equal(command, "unmap");
      return new Set([3000]);
    }, print: (message) => messages.push(message), choose: (label, rows) => {
      assert.equal(label, prompt);
      return rows[1];
    } };
    assert.equal(await handler(opts), 0);
    assert.deepEqual(calls, [["list"], [command, second]]);
    assert.deepEqual(messages, [`${verb}: sandbox:3000 → http://127.0.0.1:50001/`]);
    calls.length = 0;
    assert.equal(await handler({ ...opts, choose: () => "" }), 130);
    await assert.rejects(handler({ ...opts, choose: () => "3000\thttp://127.0.0.1:22/" }), /listed port/);
    assert.deepEqual(calls, [["list"], ["list"]]);
  }
  await assert.rejects(sandboxCommands.unmap({ rpc: () => [] }), /No active loopback/);
});

test("unmap cleans all stale mappings before prompting and skips the picker if none remain", async () => {
  const stale = [{ port: 4000, hostPort: 50000 }, { port: 4000, hostPort: 50001 }];
  for (const remaining of [[mapping], []]) {
    const calls = [];
    const messages = [];
    const status = await sandboxCommands.unmap({
      rpc: (op, args) => {
        calls.push([op, args]);
        return op === "list" ? [...stale, ...remaining] : args;
      },
      listeningPorts: () => new Set(remaining.map(({ port }) => port)),
      choose: (prompt, rows) => {
        assert.ok(remaining.length, "picker must not open after removing all mappings");
        assert.equal(prompt, "Unmap> ");
        assert.deepEqual(rows, ["3000\thttp://127.0.0.1:49152/"]);
        assert.equal(messages.length, stale.length);
        return null;
      },
      print: (message) => messages.push(message),
    });
    assert.equal(status, remaining.length ? 130 : 0);
    assert.deepEqual(calls, [["list", undefined], ...stale.map((item) => ["unmap", item])]);
    assert.deepEqual(messages, stale.map(({ port, hostPort }) => `Unmapped: sandbox:${port} → http://127.0.0.1:${hostPort}/`));
  }
});

test("unmap leaves mappings alone if listener detection fails", async () => {
  await assert.rejects(sandboxCommands.unmap({
    rpc: (op) => { assert.equal(op, "list"); return [mapping]; },
    listeningPorts: () => { throw new Error("Cannot read TCP listeners"); },
  }), /Cannot read TCP listeners/);
});

test("open without mappings offers to map and runs the normal map flow on confirmation", async () => {
  const calls = [];
  const messages = [];
  const prompts = [];
  const answers = [" Yes ", ""];
  const status = await sandboxCommands.open({
    rpc: (...args) => { calls.push(args); return args[0] === "list" ? [] : mapping; },
    listeners: () => [reachable],
    choose: (prompt, rows) => {
      assert.equal(prompt, "Port> ");
      assert.deepEqual(rows, ["3000\tnode"]);
      return rows[0];
    },
    ask: (prompt) => { prompts.push(prompt); return answers.shift(); },
    print: (message) => messages.push(message),
  });
  assert.equal(status, 0);
  assert.deepEqual(prompts, ["No active loopback TCP mappings. Run misb map? [y/N] ", "Host port [Enter: auto]: "]);
  assert.deepEqual(calls, [["list"], ["map", { port: 3000, hostPort: null }]]);
  assert.deepEqual(messages, ["Mapped: sandbox:3000 → http://127.0.0.1:49152/"]);
});

test("open without mappings does nothing when declined or cancelled", async () => {
  const never = () => assert.fail("unexpected action");
  for (const [answer, status] of [["", 0], ["n", 0], ["maybe", 0], [null, 130]]) {
    assert.equal(await sandboxCommands.open({
      rpc: (operation) => { assert.equal(operation, "list"); return []; },
      ask: () => answer, listeners: never, choose: never, print: never,
    }), status);
  }
});

test("exit sends only a request for its own sandbox and reports acceptance, not completion", async () => {
  const messages = [];
  const rpc = mockedRpc((binary, args) => {
    assert.equal(binary, "curl");
    assert.equal(args.at(-1), `http://host.docker.internal:37641/v1/${id}/exit`);
    assert.equal(args[args.indexOf("--data-binary") + 1], "{}");
    return response({ accepted: true }, 202);
  });
  assert.equal(await sandboxCommands.exit({ rpc, print: (message) => messages.push(message) }), 0);
  assert.deepEqual(messages, ["Sandbox stop requested."]);
  assert.throws(() => mockedRpc(() => response({ accepted: false }, 202))("exit"), /Invalid response/);
  assert.throws(() => mockedRpc(() => response({ accepted: true }))("exit"), /request failed/);
  assert.throws(() => mockedRpc(() => response({}, 404))("exit"), /No matching port mapping or operation/);
});

test("installed CLI resolves the sandbox client without packaging host commands", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "misb-client-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const file of ["cli.mjs", "client.mjs", "port-listeners.mjs"]) {
    copyFileSync(new URL(`../sbx/misb/${file}`, import.meta.url), join(dir, file));
  }
  const bin = join(dir, "misb");
  symlinkSync("cli.mjs", bin);
  const exec = (...args) => spawnSync(process.execPath, [bin, ...args], { encoding: "utf8" });
  assert.equal(exec("--help").stdout.trim(), "Usage in a sandbox: misb map | unmap | open | exit | loopback status/start");
  for (const args of [[], ["restart"], ["status", "extra"]]) {
    const result = exec("loopback", ...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage: misb loopback status \| start/);
  }
  for (const command of ["serve", "service", "archive", "up", "client", "toString"]) assert.equal(exec(command).status, 1);
  for (const command of ["map", "unmap", "open", "exit"]) {
    const result = exec(command);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /require an interactive terminal/);
  }
});
