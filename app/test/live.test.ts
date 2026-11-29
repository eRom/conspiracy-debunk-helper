import { describe, expect, test } from "bun:test";
import { openLiveStream, type LiveSource } from "../web/live.ts";

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 2;

class FakeSource implements LiveSource {
  readyState = CONNECTING;
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  closed = false;
  close(): void {
    this.closed = true;
    this.readyState = CLOSED;
  }
  open(): void {
    this.readyState = OPEN;
    this.onopen?.({});
  }
  fail(readyState: number): void {
    this.readyState = readyState;
    this.onerror?.({});
  }
}

function harness() {
  const sources: FakeSource[] = [];
  const timers: Array<{ callback: () => void; ms: number }> = [];
  const messages: string[] = [];
  const flags = { offline: false };
  openLiveStream({
    createSource: () => {
      const source = new FakeSource();
      sources.push(source);
      return source;
    },
    onOpen: () => {
      flags.offline = false;
    },
    onError: () => {
      flags.offline = true;
    },
    onMessage: (data) => messages.push(data),
    setTimer: (callback, ms) => timers.push({ callback, ms }),
  });
  /** Déclenche la minuterie en attente, comme si le délai était écoulé. */
  const fireTimer = (): void => timers.shift()!.callback();
  return { sources, timers, messages, flags, fireTimer };
}

describe("live stream", () => {
  test("a closed source is replaced by exactly one new source after the delay", () => {
    const { sources, timers, flags, fireTimer } = harness();
    sources[0]!.fail(CLOSED);
    expect(flags.offline).toBe(true);
    expect(sources).toHaveLength(1);
    expect(timers).toHaveLength(1);
    fireTimer();
    expect(sources).toHaveLength(2);
    expect(timers).toHaveLength(0);
  });

  test("an error while the browser is still reconnecting creates no new source", () => {
    const { sources, timers, flags } = harness();
    sources[0]!.fail(CONNECTING);
    expect(flags.offline).toBe(true);
    expect(sources).toHaveLength(1);
    expect(timers).toHaveLength(0);
  });

  test("repeated closes keep retrying until a source opens", () => {
    const { sources, fireTimer, flags } = harness();
    for (let attempt = 1; attempt <= 4; attempt++) {
      sources.at(-1)!.fail(CLOSED);
      fireTimer();
      expect(sources).toHaveLength(attempt + 1);
    }
    sources.at(-1)!.open();
    expect(flags.offline).toBe(false);
  });

  test("opening after a reconnect clears the offline flag", () => {
    const { sources, fireTimer, flags } = harness();
    sources[0]!.fail(CLOSED);
    expect(flags.offline).toBe(true);
    fireTimer();
    sources[1]!.open();
    expect(flags.offline).toBe(false);
  });

  test("a second error on the same closed source does not queue a second retry", () => {
    const { sources, timers, fireTimer } = harness();
    sources[0]!.fail(CLOSED);
    sources[0]!.onerror?.({});
    expect(timers).toHaveLength(1);
    fireTimer();
    expect(sources).toHaveLength(2);
  });

  test("an old closed source can no longer reach the handlers", () => {
    const { sources, messages, flags, fireTimer } = harness();
    const old = sources[0]!;
    old.fail(CLOSED);
    fireTimer();
    sources[1]!.open();
    old.onopen?.({});
    old.onmessage?.({ data: "stale" });
    old.onerror?.({});
    expect(old.closed).toBe(true);
    expect(messages).toEqual([]);
    expect(flags.offline).toBe(false);
    expect(sources).toHaveLength(2);
  });

  test("messages from the live source reach the handler", () => {
    const { sources, messages } = harness();
    sources[0]!.onmessage?.({ data: "hello" });
    expect(messages).toEqual(["hello"]);
  });
});
