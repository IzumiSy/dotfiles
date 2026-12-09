#!/usr/bin/env node
// List IPv4-capable TCP listeners in the sandbox's network namespace.
import { readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { createConnection } from "node:net";
import { endianness, networkInterfaces } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

function readOptional(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return "";
  }
}

function ingressAddress(routes, interfaces) {
  // shortcut: use the default-route IPv4 interface; revisit for multi-homed sandboxes.
  const defaults = routes.split("\n").slice(1).map((line) => line.trim().split(/\s+/))
    .filter((fields) => fields[1] === "00000000" && (parseInt(fields[3], 16) & 1))
    .sort((a, b) => Number(a[6]) - Number(b[6]));
  for (const [name] of defaults) {
    const address = interfaces[name]?.find((entry) => entry.family === "IPv4" && !entry.internal)?.address;
    if (address) return address;
  }
}

function canConnect(host, port) {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port, family: 4 });
    const done = (reachable) => { socket.destroy(); resolve(reachable); };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.setTimeout(300, () => done(false));
  });
}

function* readTcpListeners(procRoot) {
  const tcp = readFileSync(join(procRoot, "net/tcp"), "utf8");
  const tcp6 = readOptional(join(procRoot, "net/tcp6"));
  for (const [table, ipv6] of [[tcp, false], [tcp6, true]]) {
    for (const line of table.split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      if (fields.length < 10 || fields[3] !== "0A") continue;
      const [hex, portHex] = fields[1].split(":");
      if (hex.length !== (ipv6 ? 32 : 8) || !/^[\da-f]+$/i.test(hex) || !/^[\da-f]{4}$/i.test(portHex)) {
        throw new Error(`Invalid IPv${ipv6 ? 6 : 4} TCP listener address in /proc`);
      }
      yield { hex, port: parseInt(portHex, 16), inode: `socket:[${fields[9]}]` };
    }
  }
}

export function listeningPorts(procRoot = "/proc") {
  return new Set([...readTcpListeners(procRoot)].map(({ port }) => port));
}

export async function scan(procRoot = "/proc", interfaces) {
  const listeners = [];
  const candidates = [];
  const mappedPrefix = Buffer.from("00000000000000000000ffff", "hex");
  for (const { hex, port, inode } of readTcpListeners(procRoot)) {
    const bytes = Buffer.from(hex, "hex");
    if (endianness() === "LE") {
      for (let i = 0; i < bytes.length; i += 4) bytes.subarray(i, i + 4).reverse();
    }
    if (bytes.length === 4) listeners.push({ port, address: [...bytes].join("."), inode });
    else if (bytes.every((byte) => byte === 0)) candidates.push({ port, address: "::", inode });
    else if (bytes.subarray(0, 12).equals(mappedPrefix)) {
      candidates.push({ port, address: `::ffff:${[...bytes.subarray(12)].join(".")}`, inode });
    }
  }

  const host = candidates.length && ingressAddress(readOptional(join(procRoot, "net/route")), interfaces ?? networkInterfaces());
  if (host) {
    // An IPv4 listener on the same endpoint would make a probe ambiguous.
    const covered = new Set(listeners.filter(({ address }) => address === "0.0.0.0" || address === host)
      .map(({ port }) => port));
    const bindings = ["::", "::ffff:0.0.0.0", `::ffff:${host}`];
    const probes = new Map();
    const reachable = await Promise.all(candidates.map(async (listener) => {
      const { port, address } = listener;
      if (covered.has(port) || !bindings.includes(address)) return;
      // /proc does not expose IPV6_V6ONLY; connect without sending application data.
      if (!probes.has(port)) probes.set(port, canConnect(host, port));
      if (await probes.get(port)) return listener;
    }));
    listeners.push(...reachable.filter(Boolean));
  }
  if (!listeners.length) return [];

  const processes = new Map(listeners.map(({ inode }) => [inode, new Set()]));
  for (const pid of readdirSync(procRoot)) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const name = readFileSync(join(procRoot, pid, "comm"), "utf8")
        .replace(/[\p{C}\p{Z}]/gu, " ").replace(/\s+/gu, " ").trim() || "-";
      for (const fd of readdirSync(join(procRoot, pid, "fd"))) {
        let inode;
        try {
          inode = readlinkSync(join(procRoot, pid, "fd", fd));
        } catch {
          continue;
        }
        processes.get(inode)?.add(name);
      }
    } catch (error) {
      // Processes may disappear or hide their descriptors while scanning.
      if (!error.code) throw error;
    }
  }

  const rows = new Map();
  for (const { port, address, inode } of listeners) {
    const names = processes.get(inode);
    for (const name of names.size ? names : ["-"]) {
      rows.set(JSON.stringify([port, address, name]), {
        port, address, process: name, loopback: address.startsWith("127."),
      });
    }
  }
  const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  return [...rows.values()].sort((a, b) =>
    a.port - b.port || compare(a.address, b.address) || compare(a.process, b.process));
}

if (process.argv[1] === "-" || process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    console.log(JSON.stringify(await scan()));
  } catch (error) {
    console.error(`Cannot inspect sandbox TCP listeners: ${error.message}`);
    process.exitCode = 1;
  }
}
