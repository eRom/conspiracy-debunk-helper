import { describe, expect, test } from "bun:test";
import { resolvePort } from "../src/config.ts";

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
