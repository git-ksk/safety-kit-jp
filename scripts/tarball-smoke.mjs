// Tarball smoke test: pack the six publishable packages, install
// them into an empty directory (no workspace links), and verify
// the installed artifacts work: library import, CLI shelter search
// (offline), and MCP server startup (initialize handshake).
// Run after `npm run build`. Publishes nothing.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PACKAGES = ["core", "data", "shelters", "watcher", "mcp", "cli"];
const root = process.cwd();
const work = mkdtempSync(join(tmpdir(), "safety-kit-jp-smoke-"));
const run = (cmd, args, cwd) =>
  execFileSync(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });

try {
  const tarballs = [];
  for (const dir of PACKAGES) {
    const out = run("npm", ["pack", "--workspace", `packages/${dir}`,
      "--pack-destination", work, "--json"], root);
    const [packed] = JSON.parse(out);
    tarballs.push(join(work, packed.filename));
    console.log(`packed ${packed.name}@${packed.version} (${packed.filename})`);
  }
  const app = join(work, "app");
  run("mkdir", ["-p", app], work);
  writeFileSync(join(app, "package.json"),
    JSON.stringify({ name: "smoke", private: true, type: "module" }));
  run("npm", ["install", "--no-audit", "--no-fund", ...tarballs], app);
  console.log("installed into empty directory:", readdirSync(join(app, "node_modules", "@safety-kit-jp")).join(", "));

  // Library import from the installed tarballs.
  writeFileSync(join(app, "check.mjs"), `
    import { searchShelters } from "@safety-kit-jp/shelters";
    const res = await searchShelters({ lat: 35.4657, lon: 139.6223, limit: 1 });
    if (!res.ok || res.data.hits.length !== 1) {
      console.error("library shelter search failed", JSON.stringify(res).slice(0, 400));
      process.exit(1);
    }
    console.log("library ok:", res.data.hits[0].name);
  `);
  console.log(run("node", ["check.mjs"], app).trim());

  // CLI from the installed bin.
  const cliOut = run(join(app, "node_modules", ".bin", "safety-kit-jp"),
    ["shelters", "--lat", "35.4657", "--lon", "139.6223", "--limit", "1"], app);
  if (!cliOut.includes("避難")) throw new Error(`CLI output unexpected: ${cliOut.slice(0, 200)}`);
  console.log("cli ok");

  // MCP server startup: initialize handshake over stdio.
  await new Promise((resolve, reject) => {
    const child = spawn(join(app, "node_modules", ".bin", "safety-kit-jp-mcp"), [], { cwd: app });
    let buffer = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("MCP initialize timed out"));
    }, 15000);
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      if (buffer.includes('"result"')) {
        clearTimeout(timer);
        child.kill();
        console.log("mcp ok");
        resolve();
      }
    });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.stdin.write(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: {
        protocolVersion: "2024-11-05", capabilities: {},
        clientInfo: { name: "tarball-smoke", version: "0.0.0" },
      },
    }) + "\n");
  });
  console.log("tarball smoke passed");
} finally {
  rmSync(work, { recursive: true, force: true });
}
