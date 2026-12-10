import { errorResponse, type ErrorResponseBody } from "./errors.js";

export interface PaginationQuery {
  limit: number;
  cursor?: Record<string, string>;
}

export type PaginationParseResult =
  | { ok: true; value: PaginationQuery }
  | { ok: false; error: ErrorResponseBody };

export function parsePaginationQuery(
  input: { limit?: string; cursor?: string },
  options: { defaultLimit: number; maxLimit: number; errorCode: string }
): PaginationParseResult {
  let limit = options.defaultLimit;
  if (input.limit !== undefined && input.limit.trim() !== "") {
    const parsed = Number(input.limit);
    if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > options.maxLimit) {
      return {
        ok: false,
        error: errorResponse(options.errorCode, `limit must be an integer between 1 and ${options.maxLimit}.`)
      };
    }
    limit = parsed;
  }

  const rawCursor = input.cursor?.trim();
  let cursor: Record<string, string> | undefined;
  if (rawCursor) {
    cursor = decodeCursor(rawCursor);
    if (!cursor) {
      return {
        ok: false,
        error: errorResponse(options.errorCode, "cursor is invalid or expired.")
      };
    }
  }

  return {
    ok: true,
    value: {
      limit,
      cursor
    }
  };
}

export function encodeCursor<T extends object>(value: T): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeCursor(value: string): Record<string, string> | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown;
    if (!isRecord(parsed)) {
      return undefined;
    }

    const entries = Object.entries(parsed);
    if (entries.length === 0 || !entries.every(([, entry]) => typeof entry === "string" && entry.length > 0)) {
      return undefined;
    }
    return Object.fromEntries(entries) as Record<string, string>;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
