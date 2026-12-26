import { pathToFileURL } from "node:url";

const sep = process.argv.indexOf("--", 2);
if (sep < 2 || !process.argv[sep + 1]) {
  console.error("pi-herdr-subagents: invalid launcher arguments");
  process.exit(2);
}

for (const entry of process.argv.slice(2, sep)) {
  const eq = entry.indexOf("=");
  if (eq <= 0) {
    console.error(`pi-herdr-subagents: invalid env entry: ${entry}`);
    process.exit(2);
  }
  process.env[entry.slice(0, eq)] = entry.slice(eq + 1);
}

const [entrypoint, ...rest] = process.argv.slice(sep + 1);
process.argv = [process.execPath, entrypoint, ...rest];
await import(pathToFileURL(entrypoint).href);
