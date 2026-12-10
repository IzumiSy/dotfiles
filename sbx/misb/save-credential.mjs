import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

try {
  const expectedId = process.argv[2];
  const { id, token } = JSON.parse(readFileSync(0, "utf8"));
  if (typeof id !== "string" || id !== expectedId || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) ||
      typeof token !== "string" || !/^[A-Za-z0-9.-]{2,63}\.[0-9a-f]{64}$/.test(token)) {
    throw new Error("Invalid publisher credential");
  }

  const dir = join(homedir(), ".local", "state", "misb");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error("Not a credential directory");
  chmodSync(dir, 0o700);
  const tmp = mkdtempSync(join(dir, ".publisher-"));
  try {
    const source = join(tmp, "publisher.json");
    writeFileSync(source, JSON.stringify({ id, token }), { mode: 0o600, flag: "wx" });
    chmodSync(source, 0o600);
    renameSync(source, join(dir, "publisher.json"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
} catch {
  // JSON parsing errors can quote stdin; never echo them.
  console.error("Could not save the misb publisher credential.");
  process.exitCode = 1;
}
