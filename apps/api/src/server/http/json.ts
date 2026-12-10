import { errorResponse, type ParseResult } from "./errors.js";

/**
 * Upper bound for JSON request bodies. Edits carry base64 reference images (each capped at 50MB)
 * and masks; project snapshots are allowed up to 100MB, so the body limit has to stay above that.
 */
export const MAX_JSON_BODY_BYTES = 128 * 1024 * 1024;

export async function readJson(request: Request): Promise<ParseResult<unknown>> {
  const contentType = request.headers.get("content-type");
  // Every API client sends an explicit JSON content type, so a missing header is treated like
  // an unsupported one. This also keeps simple form/text cross-site requests from being parsed.
  if (!contentType || !isJsonContentType(contentType)) {
    return {
      ok: false,
      error: errorResponse("unsupported_media_type", "请求 Content-Type 必须是 application/json。")
    };
  }

  // Reject declared oversized bodies before reading anything when the header is available.
  const contentLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_JSON_BODY_BYTES) {
    return tooLarge();
  }

  const body = await readBodyText(request);
  if (!body.ok) {
    return body.tooLarge
      ? tooLarge()
      : {
          ok: false,
          error: errorResponse("invalid_request_body", "请求体读取失败，请重试。")
        };
  }

  if (body.text.trim().length === 0) {
    return {
      ok: false,
      error: errorResponse("empty_json", "请求体不能为空，必须是有效的 JSON。")
    };
  }

  try {
    return {
      ok: true,
      value: JSON.parse(body.text) as unknown
    };
  } catch {
    return {
      ok: false,
      error: errorResponse("invalid_json", "请求体必须是有效的 JSON。")
    };
  }
}

/**
 * Reads the body incrementally so a missing or lying Content-Length cannot bypass the limit.
 * Reading stops as soon as the accumulated byte count exceeds the cap.
 */
async function readBodyText(
  request: Request
): Promise<{ ok: true; text: string } | { ok: false; tooLarge: boolean }> {
  if (!request.body) {
    return { ok: true, text: "" };
  }

  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let receivedBytes = 0;
  let text = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        text += decoder.decode();
        return { ok: true, text };
      }

      receivedBytes += value.byteLength;
      if (receivedBytes > MAX_JSON_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, tooLarge: true };
      }

      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return { ok: false, tooLarge: false };
  }
}

function tooLarge(): ParseResult<unknown> {
  return {
    ok: false,
    error: errorResponse("request_too_large", "请求体过大。"),
    status: 413
  };
}

function isJsonContentType(contentType: string): boolean {
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "application/json" || Boolean(mediaType?.endsWith("+json"));
}

/** Routes that parse the body themselves (for example multipart-like JSON deletes) share the same rule. */
export function hasJsonContentType(request: Request): boolean {
  const contentType = request.headers.get("content-type");
  return Boolean(contentType) && isJsonContentType(contentType ?? "");
}
