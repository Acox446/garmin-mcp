import { isJsonContentType, OAuthError, OAuthErrorCode } from "@modelcontextprotocol/server";
import { z } from "zod";
import { parse } from "./parse.js";
import { isAllowedRedirectUri } from "./redirect-uri.js";

const TIMEOUT_MS = 3000;
const MAX_BYTES = 5 * 1024;
const CLAUDE_DOCUMENT_URL = /^https:\/\/claude\.ai\/[^?#]+$/;

const documentSchema = z.object({
  client_name: z.string(),
  redirect_uris: z
    .array(z.url())
    .min(1)
    .transform((uris) => uris.filter(isAllowedRedirectUri)),
  token_endpoint_auth_method: z.literal("none"),
});
type ClientMetadataDocument = z.infer<typeof documentSchema> & { client_id: string };

export type FetchDocument = (url: string, init: RequestInit) => Promise<Response>;

export function isClientMetadataUrl(clientId: string): boolean {
  return CLAUDE_DOCUMENT_URL.test(clientId) && new URL(clientId).href === clientId;
}

async function readText(body: ReadableStream<Uint8Array>): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > MAX_BYTES) throw new Error(`The document is larger than ${String(MAX_BYTES)} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJson(fetchDocument: FetchDocument, url: string): Promise<unknown> {
  const response = await fetchDocument(url, {
    headers: { Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.status !== 200 || response.body === null) throw new Error(`Unexpected HTTP ${String(response.status)}`);
  if (!isJsonContentType(response.headers.get("content-type"))) throw new Error("The document is not served as JSON");
  return JSON.parse(await readText(response.body));
}

async function readDocument(fetchDocument: FetchDocument, url: string): Promise<unknown> {
  try {
    return await readJson(fetchDocument, url);
  } catch (error) {
    console.error(`${new Date().toISOString()} Reading client metadata from ${url} failed:`, error);
    throw new OAuthError(OAuthErrorCode.TemporarilyUnavailable, "The client metadata document could not be read, try again later");
  }
}

export async function readClientMetadata(fetchDocument: FetchDocument, url: string): Promise<ClientMetadataDocument> {
  const document = await readDocument(fetchDocument, url);
  return parse(documentSchema.extend({ client_id: z.literal(url) }), document, OAuthErrorCode.InvalidClient);
}
