#!/usr/bin/env node
import { existsSync } from "node:fs";

// The Kit does not install the host controller or publisher.
const hasHostCommands = existsSync(new URL("host.mjs", import.meta.url));
const hostUsage = "Usage on the host: misb up [id] | down | ls [args...] | prune [args...] | service start/status | ports <machine> [--probe | <sandbox-uuid> <sandbox-port> <host-port>]";
const clientUsage = "Usage in a sandbox: misb map | unmap | open | exit | loopback status/start";
const [command = "help", ...args] = process.argv.slice(2);

function help(args) {
  if (!hasHostCommands && args.length) throw new Error(clientUsage);
  console.log(hasHostCommands ? `${hostUsage}\n${clientUsage}` : clientUsage);
}

try {
  const commands = hasHostCommands
    ? (await import("./host.mjs")).hostCommands()
    : (await import("./client.mjs")).clientCommands(clientUsage);
  const handlers = { ...commands, help, "-h": help, "--help": help };
  if (!Object.hasOwn(handlers, command)) {
    throw new Error(hasHostCommands ? `Unknown host command or arguments: ${command}. Run misb --help.` : clientUsage);
  }
  process.exitCode = await handlers[command](args) ?? 0;
} catch (error) {
  if (error instanceof SyntaxError) console.error("Invalid misb state or command response.");
  else if (error.message) console.error(error.message);
  process.exitCode = error.exitCode ?? 1;
}
