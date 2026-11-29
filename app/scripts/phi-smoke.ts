// Spike : prouve que le runner Phi se pilote depuis un process Bun, y compris orphelin.
// AUCUN appel à /api/depot ici. Ne jamais cliquer le widget Turnstile.
import { spawn } from "node:child_process";
import { mkdirSync, openSync, existsSync } from "node:fs";
import { join } from "node:path";
import { CONFIG, childEnv } from "../src/config";
import { runPhiScript } from "../src/phi";

const TASK_NAME = "debunk-desk-smoke";
const logPath = join(CONFIG.logsDir, "phi-smoke-detached.txt");

mkdirSync(CONFIG.logsDir, { recursive: true });

// Mode détaché : le parent se relance lui-même orphelin (parent = launchd) puis sort aussitôt.
if (process.argv.includes("--detached")) {
  const out = openSync(logPath, "w");
  const child = spawn(process.execPath, [import.meta.path, "--child"], {
    detached: true,
    stdio: ["ignore", out, out],
    env: childEnv(),
    cwd: CONFIG.projectRoot,
  });
  child.unref();
  console.log(`detached child pid=${child.pid} log=${logPath}`);
  process.exit(0);
}

const round1 = `
await enterContext({ kind: 'agent', name: ${JSON.stringify(TASK_NAME)} })
await openTab('https://conspiracydebunk.info/participer/')
await waitForFunction("(document.querySelector('[name=\\"cf-turnstile-response\\"]')?.value || '').length > 0", { timeout: 30 })
const tokenLen = await js("(document.querySelector('[name=\\"cf-turnstile-response\\"]')?.value || '').length")
const asyncValue = await js("(async () => 42)()")
cliLog(JSON.stringify({ tokenLen, asyncValue }))
`;

const round2 = `
await enterContext({ kind: 'agent', name: ${JSON.stringify(TASK_NAME)} })
cliLog(JSON.stringify(await complete({ success: true, message: 'smoke', immediate: true })))
`;

if (process.argv.includes("--child")) console.log(`child pid=${process.pid} ppid=${process.ppid}`);
const first = await runPhiScript(round1, { onLine: (line) => console.log(`[round1] ${line}`) });
console.log(`round1 exit=${first.exitCode}`);
if (first.exitCode !== 0) {
  console.log("round2 skipped: round1 failed");
  process.exit(1);
}
const second = await runPhiScript(round2, { onLine: (line) => console.log(`[round2] ${line}`) });
console.log(`round2 exit=${second.exitCode}`);
process.exit(second.exitCode);
