import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { endianness, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { listeningPorts, scan } from "../sbx/misb/port-listeners.mjs";

const tmp = mkdtempSync(join(tmpdir(), "port-listeners-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
const header = "sl local_address rem_address st tx_queue tr retrnsmt uid timeout inode\n";
function fixture() {
  const root = mkdtempSync(join(tmp, "proc-"));
  mkdirSync(join(root, "net"));
  return root;
}
function tcpRow(address, port, inode, state = "0A") {
  const bytes = Buffer.from(typeof address === "string" ? address.split(".").map(Number) : address);
  if (endianness() === "LE") {
    for (let i = 0; i < bytes.length; i += 4) bytes.subarray(i, i + 4).reverse();
  }
  return `0: ${bytes.toString("hex")}:${port.toString(16).padStart(4, "0")} 00000000:0000 ${state} 0:0 00:0 0 1000 0 ${inode}\n`;
}
function processFiles(root, pid, name, inodes) {
  const directory = join(root, String(pid));
  mkdirSync(join(directory, "fd"), { recursive: true });
  if (name !== null) writeFileSync(join(directory, "comm"), name);
  for (const [number, inode] of inodes.entries()) {
    symlinkSync(`socket:[${inode}]`, join(directory, "fd", String(number)));
  }
}

test("scans IPv4 listeners, deduplicates owners and tolerates missing process files", async () => {
  const root = fixture();
  writeFileSync(join(root, "net/tcp"), header +
    tcpRow("192.168.1.5", 65535, 30) + tcpRow("0.0.0.0", 3000, 10) +
    tcpRow("0.0.0.0", 3000, 11) + tcpRow("127.0.0.2", 8000, 20) +
    tcpRow("127.0.0.1", 5432, 40, "01") + tcpRow("0.0.0.0", 5173, 50) + "short row\n");
  processFiles(root, 100, "node\n", [10, 11]);
  processFiles(root, 101, "node\n", [10]);
  processFiles(root, 102, "py\tworker\x1b\n", [20]);
  processFiles(root, 103, null, [30]);
  mkdirSync(join(root, "104"));
  processFiles(root, 105, "other\n", []);
  writeFileSync(join(root, "105/fd/0"), "not a socket symlink");
  processFiles(root, 106, " \x00\n", [50]);
  processFiles(root, "not-a-pid", "ignored\n", [10]);
  const expected = [
    { port: 3000, address: "0.0.0.0", process: "node", loopback: false },
    { port: 5173, address: "0.0.0.0", process: "-", loopback: false },
    { port: 8000, address: "127.0.0.2", process: "py worker", loopback: true },
    { port: 65535, address: "192.168.1.5", process: "-", loopback: false },
  ];
  assert.deepEqual(await scan(root), expected);
  assert.deepEqual(listeningPorts(root), new Set([3000, 5173, 8000, 65535]));
  processFiles(root, 107, "another\n", [10]);
  assert.deepEqual(await scan(root), [{ ...expected[0], process: "another" }, ...expected]);
});

test("includes only tcp6 listeners reachable on the ingress IPv4 address", async (t) => {
  async function listen(options) {
    const server = createServer();
    t.after(() => server.close());
    server.listen({ port: 0, ...options });
    await once(server, "listening");
    return server.address().port;
  }
  const dual = await listen({ host: "::" });
  const v6Only = await listen({ host: "::", ipv6Only: true });
  const mapped = await listen({ host: "127.0.0.1" });
  const wildcard = Array(16).fill(0);
  const v4Mapped = (last) => [...Array(10).fill(0), 255, 255, 127, 0, 0, last];
  const root = fixture();
  const tcp = join(root, "net/tcp");
  writeFileSync(tcp, header);
  writeFileSync(join(root, "net/tcp6"), header + tcpRow(wildcard, dual, 10) +
    tcpRow(wildcard, v6Only, 20) + tcpRow(v4Mapped(1), mapped, 30) +
    tcpRow(v4Mapped(2), dual, 40) + tcpRow([...wildcard.slice(1), 1], dual, 50));
  processFiles(root, 100, "dev-server\n", [10, 30]);
  processFiles(root, 101, "wrong-owner\n", [20, 40, 50]);

  // Use loopback as the fixture's ingress so the TCP checks work on macOS too.
  const interfaces = { eth0: [{ family: "IPv4", address: "127.0.0.1", internal: false }] };
  assert.deepEqual(await scan(root, interfaces), []);
  assert.deepEqual(listeningPorts(root), new Set([dual, v6Only, mapped]));
  writeFileSync(join(root, "net/route"), "Iface Destination Gateway Flags RefCnt Use Metric Mask\n" +
    "eth0 00000000 0100000A 0003 0 0 100 00000000\n");
  const expected = [
    { port: dual, address: "::", process: "dev-server", loopback: false },
    { port: mapped, address: "::ffff:127.0.0.1", process: "dev-server", loopback: false },
  ];
  assert.deepEqual(await scan(root, interfaces), expected.sort((a, b) => a.port - b.port));

  // A separate IPv4 listener on the port must not make the IPv6-only one appear reachable.
  await listen({ host: "0.0.0.0", port: v6Only });
  writeFileSync(tcp, header + tcpRow("0.0.0.0", v6Only, 60));
  assert.deepEqual(await scan(root, interfaces), [
    ...expected, { port: v6Only, address: "0.0.0.0", process: "-", loopback: false },
  ].sort((a, b) => a.port - b.port));
});

test("distinguishes an empty table from a missing or malformed table", async () => {
  const root = fixture();
  const tcp = join(root, "net/tcp");
  const tcp6 = join(root, "net/tcp6");
  writeFileSync(tcp, header);
  assert.deepEqual(await scan(root), []);
  writeFileSync(tcp6, header + tcpRow("0.0.0.0", 3000, 10));
  await assert.rejects(scan(root), /Invalid IPv6 TCP listener address/);
  unlinkSync(tcp6);
  writeFileSync(tcp, header + "0: ZZZZZZZZ:0BB8 00000000:0000 0A 0:0 00:0 0 1000 0 10\n");
  await assert.rejects(scan(root), /Invalid IPv4 TCP listener address/);
  unlinkSync(tcp);
  await assert.rejects(scan(root), { code: "ENOENT" });
});

test("runs as a file and through ESM stdin without importing project modules", () => {
  const root = fixture();
  writeFileSync(join(root, "net/tcp"), header + tcpRow("0.0.0.0", 3000, 10));
  const shadow = join(root, "shadow");
  mkdirSync(shadow);
  writeFileSync(join(shadow, "package.json"), '{"type":"commonjs"}');
  writeFileSync(join(shadow, "fs.js"), 'throw new Error("project fs.js imported");\n');
  const source = readFileSync(new URL("../sbx/misb/port-listeners.mjs", import.meta.url), "utf8");
  // Change only the default proc root so the CLI can be checked on macOS too.
  assert.ok(source.includes('scan(procRoot = "/proc"'));
  const input = source.replace('scan(procRoot = "/proc"', `scan(procRoot = ${JSON.stringify(root)}`);
  const script = join(tmp, "scanner.mjs");
  writeFileSync(script, input);
  for (const args of [[script], ["--input-type=module", "-"]]) {
    const run = () => spawnSync(process.execPath, args, {
      input, cwd: shadow, env: { ...process.env, NODE_PATH: shadow }, encoding: "utf8",
    });
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [
      { port: 3000, address: "0.0.0.0", process: "-", loopback: false },
    ]);
    unlinkSync(join(root, "net/tcp"));
    const failure = run();
    assert.equal(failure.status, 1);
    assert.equal(failure.stdout, "");
    assert.match(failure.stderr, /Cannot inspect sandbox TCP listeners:.*ENOENT/);
    writeFileSync(join(root, "net/tcp"), header + tcpRow("0.0.0.0", 3000, 10));
  }
});
