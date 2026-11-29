import { spawn } from "node:child_process";
import { CONFIG, childEnv } from "./config";

export interface PhiRunOptions {
  timeoutMs?: number;
  onLine?: (line: string) => void;
}

/**
 * Lance un round Phi : le script est écrit sur le stdin du runner.
 * stdout et stderr sont concaténés ; onLine reçoit chaque ligne au fil de l'eau.
 * Le runner (pid noté au lancement) est tué au-delà de timeoutMs.
 */
export function runPhiScript(
  script: string,
  opts: PhiRunOptions = {},
): Promise<{ exitCode: number; stdout: string }> {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  return new Promise((resolve, reject) => {
    const child = spawn(CONFIG.bins.node, [CONFIG.phiRunner], {
      cwd: CONFIG.projectRoot,
      env: childEnv({ PHI_NO_SESSION_MIRROR: "1" }),
      stdio: ["pipe", "pipe", "pipe"],
    });
    const runnerPid = child.pid;
    let stdout = "";
    let pending = "";
    let timedOut = false;

    const feed = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stdout += text;
      if (!opts.onLine) return;
      pending += text;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) opts.onLine(line);
    };
    child.stdout.on("data", feed);
    child.stderr.on("data", feed);

    const timer = setTimeout(() => {
      timedOut = true;
      if (runnerPid !== undefined) {
        try {
          process.kill(runnerPid, "SIGKILL");
        } catch {
          // déjà terminé
        }
      }
    }, timeoutMs);

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (pending && opts.onLine) opts.onLine(pending);
      if (timedOut) stdout += `\n[phi] runner killed after ${timeoutMs} ms\n`;
      resolve({ exitCode: timedOut ? 124 : (code ?? 1), stdout });
    });

    child.stdin.on("error", () => {
      // le runner a pu se fermer avant la fin de l'écriture : le code de sortie le dira
    });
    child.stdin.end(script);
  });
}
