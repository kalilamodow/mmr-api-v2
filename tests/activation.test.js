import { afterAll, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";

let outcome;
const login = mock(async () => {
  if (outcome === "login") throw new Error("fetch failed");
  return {};
});

class FakeSocket extends EventEmitter {
  static OPEN = 1;
  addEventListener = this.on;
  terminate() {
    this.emit("close");
  }
  constructor() {
    super();
    queueMicrotask(() => {
      if (outcome === "open") this.readyState = FakeSocket.OPEN;
      this.emit(outcome, new Error("handshake failed"));
    });
  }
}

mock.module("../src/rl/psynetauth.js", () => ({ loginToPsynet: login }));
mock.module("ws", () => ({ WebSocket: FakeSocket }));
const { RocketLeague } = await import("../src/rl/index.ts");
afterAll(() => mock.restore());

for (const failure of ["login", "error", "close", "timeout"]) {
  test(`retry after ${failure} without duplicating concurrent logins`, async () => {
    const client = new RocketLeague({}, { get: () => ({}) });
    login.mockClear();
    outcome = failure;
    const results = await Promise.allSettled([client.wake(), client.wake()]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(login).toHaveBeenCalledTimes(1);

    outcome = "open";
    await Promise.all([client.wake(), client.wake()]);
    await client.wake();
    expect(login).toHaveBeenCalledTimes(2);
    client.socket.emit("close");
  }, 10000);
}
