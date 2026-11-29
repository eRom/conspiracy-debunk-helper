import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export type Journal = (message: string) => void;

/**
 * Journal du poste de pilotage : une ligne horodatée par événement, ajoutée à `<logsDir>/desk.log`
 * et reprise sur la sortie standard. Une écriture qui échoue ne remonte jamais : le journal ne doit pas
 * casser le circuit de dépôt. Les messages ne contiennent ni jeton ni contenu de vérification.
 */
export function createJournal(
  logsDir: string,
  opts: { now?: () => number; echo?: (line: string) => void } = {},
): Journal {
  const now = opts.now ?? Date.now;
  const echo = opts.echo ?? ((line: string) => console.log(line));
  return (message) => {
    const line = new Date(now()).toISOString() + " " + message;
    echo(line);
    try {
      mkdirSync(logsDir, { recursive: true });
      appendFileSync(join(logsDir, "desk.log"), line + "\n");
    } catch (err) {
      console.error("journal not written: " + (err instanceof Error ? err.message : String(err)));
    }
  };
}
