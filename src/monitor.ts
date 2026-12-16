const PING_TIMEOUT_MS = 10_000;

type Log = (message: string) => void;

function failureUrl(url: URL): URL {
  const failure = new URL(url);
  failure.pathname = `${url.pathname.replace(/\/$/, "")}/fail`;
  return failure;
}

export async function pingMonitor(url: URL, succeeded: boolean, log: Log): Promise<void> {
  try {
    const response = await fetch(succeeded ? url : failureUrl(url), { signal: AbortSignal.timeout(PING_TIMEOUT_MS) });
    if (!response.ok) log(`The sync monitor answered the ping with HTTP ${String(response.status)}`);
  } catch (error) {
    log(`The sync monitor could not be pinged: ${error instanceof Error ? error.message : String(error)}`);
  }
}
