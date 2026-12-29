import { OAuthError, OAuthErrorCode } from "@modelcontextprotocol/server";
import type { z } from "zod";

export function parse<T>(schema: z.ZodType<T>, input: unknown, errorCode = OAuthErrorCode.InvalidRequest): T {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  throw new OAuthError(errorCode, result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "));
}
