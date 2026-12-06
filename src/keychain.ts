import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export const KEYCHAIN_SERVICE = "garmin-mcp";

export type KeychainAccount = "garmin-api-key" | "github-client-id" | "github-client-secret";

export async function readKeychainSecret(account: KeychainAccount): Promise<string> {
  try {
    const { stdout } = await run("/usr/bin/security", [
      "find-generic-password",
      "-s",
      KEYCHAIN_SERVICE,
      "-a",
      account,
      "-w",
    ]);
    return stdout.trim();
  } catch (cause) {
    throw new Error(`Keychain item "${KEYCHAIN_SERVICE}" / "${account}" is missing or not readable`, { cause });
  }
}
