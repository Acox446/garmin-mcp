import { afterEach, describe, expect, it, vi } from "vitest";
import { pingMonitor } from "../src/monitor.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

const CHECK = new URL("https://hc-ping.com/11111111-2222-3333-4444-555555555555");

function stubMonitor(answer: () => Promise<Response>): string[] {
  const pinged: string[] = [];
  vi.stubGlobal("fetch", (url: URL) => {
    pinged.push(url.href);
    return answer();
  });
  return pinged;
}

describe("pingMonitor", () => {
  it("pings the check itself after a run that read everything", async () => {
    const pinged = stubMonitor(() => Promise.resolve(new Response("OK")));
    await pingMonitor(CHECK, true, () => undefined);
    expect(pinged).toEqual([CHECK.href]);
  });

  it("pings the check's failure address after a run with failures", async () => {
    const pinged = stubMonitor(() => Promise.resolve(new Response("OK")));
    await pingMonitor(new URL(`${CHECK.href}/`), false, () => undefined);
    expect(pinged).toEqual([`${CHECK.href}/fail`]);
  });

  it("logs a ping that did not get through instead of throwing", async () => {
    const logged: string[] = [];
    stubMonitor(() => Promise.reject(new TypeError("fetch failed")));
    await pingMonitor(CHECK, true, (message) => logged.push(message));
    expect(logged).toEqual([expect.stringMatching(/could not be pinged: fetch failed/)]);
  });

  it("logs a ping the monitor refused instead of throwing", async () => {
    const logged: string[] = [];
    stubMonitor(() => Promise.resolve(new Response("gone", { status: 404 })));
    await pingMonitor(CHECK, true, (message) => logged.push(message));
    expect(logged).toEqual([expect.stringMatching(/HTTP 404/)]);
  });
});
