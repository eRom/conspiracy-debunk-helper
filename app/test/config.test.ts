import { describe, expect, test } from "bun:test";
import { resolvePort, resolvePublicOrigin } from "../src/config.ts";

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
