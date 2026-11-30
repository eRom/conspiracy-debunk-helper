import { describe, expect, test } from "bun:test";
import { auditVerdict, parseAuditOutput } from "../src/audit.ts";

const HEAD = "Dossier : articles/x\nVERIFICATION.md : 1200 / 4000 caracteres\n";

describe("parseAuditOutput", () => {
  test("parse OK output", () => {
    const r = parseAuditOutput(0, HEAD + "OK : conformite validee.\n");
    expect(r.exitCode).toBe(0);
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.quoteCheckSkipped).toBe(false);
  });

  test("parse ECHEC output", () => {
    const out =
      HEAD +
      "[ERREUR] Numerotation non sequentielle : attendu 2, trouve 3.\n" +
      "[ERREUR] Item 1 : citation non retrouvee mot pour mot dans la page CW : « abc »\n" +
      "ECHEC : 2 erreur(s) detectee(s).\n";
    const r = parseAuditOutput(1, out);
    expect(r.exitCode).toBe(1);
    expect(r.errors).toEqual([
      "Numerotation non sequentielle : attendu 2, trouve 3.",
      "Item 1 : citation non retrouvee mot pour mot dans la page CW : « abc »",
    ]);
    expect(r.warnings).toEqual([]);
    expect(r.output).toBe(out);
  });

  test("verbatim skipped is detected on the raw output, even across lines", () => {
    const out =
      HEAD + "[AVERTISSEMENT] Impossible de recuperer https://x (timeout\nsur deux lignes) ; verification verbatim ignoree.\nOK : conformite validee.\n";
    expect(parseAuditOutput(0, out).quoteCheckSkipped).toBe(true);
    expect(parseAuditOutput(0, out).quoteCheckRetryable).toBe(true);
  });

  test("only an unreadable page makes the skipped check worth replaying", () => {
    const noQuote = parseAuditOutput(0, HEAD + "[AVERTISSEMENT] Item 6 : aucun extrait entre « ... » sur la premiere ligne.\nOK : conformite validee.\n");
    expect(noQuote.quoteCheckSkipped).toBe(true);
    expect(noQuote.quoteCheckRetryable).toBe(false);
    const noUrl = parseAuditOutput(0, HEAD + "[AVERTISSEMENT] Adresse de l'article absente dans MISSION.md ; verification verbatim ignoree.\nOK : conformite validee.\n");
    expect(noUrl.quoteCheckSkipped).toBe(true);
    expect(noUrl.quoteCheckRetryable).toBe(false);
  });
});

describe("quoteCheckRetryable by cause of the unreadable page", () => {
  const unreadable = (cause: string) =>
    parseAuditOutput(0, HEAD + `[AVERTISSEMENT] Impossible de recuperer https://www.conspiracywatch.info/x.html (${cause}) ; verification verbatim ignoree.\nOK : conformite validee.\n`);

  test.each(["HTTP Error 404: Not Found", "HTTP Error 410: Gone", "HTTP Error 403: Forbidden"])(
    "a definitive client error (%s) is not worth replaying",
    (cause) => {
      const r = unreadable(cause);
      expect(r.quoteCheckSkipped).toBe(true);
      expect(r.quoteCheckRetryable).toBe(false);
    },
  );

  test.each([
    "HTTP Error 429: Too Many Requests",
    "HTTP Error 408: Request Timeout",
    "HTTP Error 503: Service Unavailable",
    "HTTP Error 500: Internal Server Error",
    "timed out",
    "<urlopen error [Errno 8] nodename nor servname provided, or not known>",
    "<urlopen error [Errno 54] Connection reset by peer>",
  ])("a passing failure (%s) is replayed", (cause) => {
    const r = unreadable(cause);
    expect(r.quoteCheckSkipped).toBe(true);
    expect(r.quoteCheckRetryable).toBe(true);
  });
});

describe("auditVerdict", () => {
  test("green output with a done row is green", () => {
    expect(auditVerdict(parseAuditOutput(0, HEAD + "OK : conformite validee.\n"), "done")).toBe("green");
  });

  test("verbatim skipped is incomplete", () => {
    const r = parseAuditOutput(
      0,
      HEAD + "[AVERTISSEMENT] Impossible de recuperer https://x (timeout) ; verification verbatim ignoree.\nOK : conformite validee.\n",
    );
    expect(r.quoteCheckSkipped).toBe(true);
    expect(auditVerdict(r, "done")).toBe("incomplete");
  });

  test("missing excerpt is incomplete", () => {
    const r = parseAuditOutput(
      0,
      HEAD + "[AVERTISSEMENT] Item 3 : aucun extrait entre « ... » sur la premiere ligne.\nOK : conformite validee.\n",
    );
    expect(r.quoteCheckSkipped).toBe(true);
    expect(auditVerdict(r, "done")).toBe("incomplete");
  });

  test("length warning stays green", () => {
    const r = parseAuditOutput(
      0,
      HEAD + "[AVERTISSEMENT] VERIFICATION.md approche la limite du formulaire.\nOK : conformite validee.\n",
    );
    expect(r.warnings).toHaveLength(1);
    expect(r.quoteCheckSkipped).toBe(false);
    expect(auditVerdict(r, "done")).toBe("green");
  });

  test("in-progress row is failed even on exit 0", () => {
    const r = parseAuditOutput(0, HEAD + "OK : conformite validee.\n");
    expect(auditVerdict(r, "in-progress")).toBe("failed");
    expect(auditVerdict(r, undefined)).toBe("failed");
  });

  test("non-zero exit is failed", () => {
    const r = parseAuditOutput(1, HEAD + "[ERREUR] x\nECHEC : 1 erreur(s) detectee(s).\n");
    expect(auditVerdict(r, "done")).toBe("failed");
  });
});
