import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadSettings, parseSettings, resolvePort, resolvePublicOrigin } from "../src/config.ts";

const EXAMPLE_PATH = join(import.meta.dir, "..", "config.example.yml");
const example = readFileSync(EXAMPLE_PATH, "utf8");

describe("parseSettings", () => {
  test("the shipped example is a valid config, with ~ expanded to the home directory", () => {
    const settings = parseSettings(example, "example");
    expect(settings.bins.claude).toBe(join(homedir(), ".local/bin/claude"));
    expect(settings.phiRunner).toBe(join(homedir(), ".claude/skills/phi-browser/scripts/runner.mjs"));
    expect(settings.bins.node).toBe("/opt/homebrew/bin/node");
    expect(typeof settings.credit).toBe("boolean");
  });

  test("every missing or mistyped key is reported in one error, with the file name", () => {
    const broken = example
      .replace(/^pseudo:.*$/m, "pseudo: ''")
      .replace(/^port:.*$/m, "port: 99999")
      .replace(/^credit:.*$/m, "credit: yes please")
      .replace(/^  agy:.*\n/m, "");
    expect(() => parseSettings(broken, "broken.yml")).toThrow(
      /^broken\.yml: .*bins\.agy must be a non-empty string.*pseudo must be a non-empty string.*credit must be true or false/,
    );
    expect(() => parseSettings(broken, "broken.yml")).toThrow(/port must be an integer from 1 to 65535/);
  });

  test("a misspelled key is rejected instead of silently ignored", () => {
    expect(() => parseSettings(example.replace("pseudo:", "pseudp:"), "typo.yml")).toThrow(/unknown key pseudp/);
    expect(() => parseSettings(example.replace("  python:", "  pyton:"), "typo.yml")).toThrow(/unknown key bins\.pyton/);
  });

  test("a file that is not a YAML mapping is rejected", () => {
    expect(() => parseSettings("bins: [unclosed", "bad.yml")).toThrow(/^bad\.yml: invalid YAML/);
    expect(() => parseSettings("- a\n- b\n", "list.yml")).toThrow(/expected a mapping/);
  });

  test("a missing config file points to the example to copy", () => {
    expect(() => loadSettings(join(import.meta.dir, "no-such-config.yml"))).toThrow(
      /copy app\/config\.example\.yml to app\/config\.yml/,
    );
  });
});

describe("resolvePort", () => {
  const fallback = 4000;

  test("a valid DESK_PORT value wins over the fallback", () => {
    expect(resolvePort("4849", fallback)).toBe(4849);
    expect(resolvePort(" 4849 ", fallback)).toBe(4849);
  });

  test("an unset variable keeps the fallback", () => {
    expect(resolvePort(undefined, fallback)).toBe(fallback);
  });

  test("an invalid value keeps the fallback", () => {
    for (const raw of ["", "abc", "48x9", "-1", "0", "65536", "12.5", "1e3"]) {
      expect(resolvePort(raw, fallback)).toBe(fallback);
    }
  });
});

describe("resolvePublicOrigin", () => {
  test("a bare https URL is kept as its origin", () => {
    expect(resolvePublicOrigin("https://forge.example.ts.net:8457")).toBe("https://forge.example.ts.net:8457");
    expect(resolvePublicOrigin(" https://forge.example.ts.net:8457/ ")).toBe("https://forge.example.ts.net:8457");
  });

  test("an unset variable keeps the desk local only", () => {
    expect(resolvePublicOrigin(undefined)).toBeNull();
  });

  test("anything but a bare https origin is ignored", () => {
    for (const raw of ["", "forge", "http://forge.example.ts.net:8457", "https://forge.example.ts.net:8457/app", "https://u:p@forge.example.ts.net", "https://forge.example.ts.net?x=1"]) {
      expect(resolvePublicOrigin(raw)).toBeNull();
    }
  });
});
