import { mkdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import type { EditImageProviderInput } from "../infrastructure/providers/image-provider.js";
import type { GenerationRecord } from "../domain/contracts.js";
import type { ErrorResponseBody, ParseResult } from "../server/http/errors.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const dataDir = resolve(repoRoot, ".codex-temp", `edit-mask-smoke-${process.pid}-${Date.now()}`);
process.env.DATA_DIR = dataDir;
process.env.SQLITE_JOURNAL_MODE = "DELETE";
process.env.SQLITE_LOCKING_MODE = "EXCLUSIVE";

mkdirSync(dataDir, { recursive: true });

const tinyPngBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";
const REFERENCE_WIDTH = 8;
const REFERENCE_HEIGHT = 6;
const PROMPT = "Add a red hat";

interface SmokeFixtures {
  /** Opaque image with a distinct color per pixel, as PNG and JPEG data URLs. */
  referencePngDataUrl: string;
  referenceJpegDataUrl: string;
  /** JPEG whose EXIF Orientation is 6, so its displayed size is 6x8 instead of 8x6. */
  orientedReferenceJpegDataUrl: string;
  /** RGB values of the reference image, to compare what the provider receives. */
  referencePixels: Buffer;
  /** Two pixels are painted: one fully transparent and one semi-transparent. */
  maskDataUrl: string;
  opaqueMaskDataUrl: string;
}

interface CapturedMultipartFile {
  field: string;
  fileName: string;
  type: string;
  bytes: Buffer;
}

interface CapturedMultipartRequest {
  fields: Record<string, string>;
  files: CapturedMultipartFile[];
}

type ValidationModules = [typeof import("../server/http/validation.js"), typeof import("../server/http/edit-mask.js")];

const capturedRequests: CapturedMultipartRequest[] = [];
let fakeOpenAIServer: Server | undefined;

async function main(): Promise<void> {
  try {
    const fixtures = await createFixtures();
    fakeOpenAIServer = await startFakeOpenAIServer();

    // The route-level checks below must only ever reach the fake server.
    process.env.OPENAI_API_KEY = "edit-mask-smoke-key";
    process.env.OPENAI_BASE_URL = fakeOpenAIBaseUrl();

    const [database, schema, generationTasks, validation, editMask, imageProvider, codexImageProvider, { app }] =
      await Promise.all([
        import("../infrastructure/database.js"),
        import("../infrastructure/schema.js"),
        import("../domain/generation/generation-tasks.js"),
        import("../server/http/validation.js"),
        import("../server/http/edit-mask.js"),
        import("../infrastructure/providers/image-provider.js"),
        import("../infrastructure/providers/codex-image-provider.js"),
        import("../server/app.js")
      ]);

    const provider = imageProvider.createOpenAIImageProvider({
      apiKey: "edit-mask-smoke-key",
      baseURL: fakeOpenAIBaseUrl(),
      model: "gpt-image-2",
      timeoutMs: 10_000
    });

    try {
      await smokeMaskValidation(fixtures, validation, editMask);
      await smokeOpenAIProviderMultipart(fixtures, provider);
      await smokeCodexRequestBody(fixtures, codexImageProvider);
      await smokeGenerationRecords(fixtures, app, generationTasks, database, schema);
    } finally {
      database.closeDatabase();
    }

    console.log("edit mask smoke checks passed");
  } finally {
    await closeFakeOpenAIServer();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function smokeMaskValidation(
  fixtures: SmokeFixtures,
  validation: ValidationModules[0],
  editMask: ValidationModules[1]
): Promise<void> {
  const plain = await resolveEdit(validation, editMask, editPayload(fixtures));
  expect(plain.ok && !Object.hasOwn(plain.value, "maskDataUrl"), "edits without a mask carry no mask field");
  const unchanged = plain.ok ? await editMask.resolveEditMask(plain.value) : undefined;
  expect(unchanged?.ok && unchanged.value === plain.value, "inputs without a mask pass through unchanged");

  const nullMask = await resolveEdit(validation, editMask, editPayload(fixtures, { maskDataUrl: null }));
  expect(nullMask.ok && !Object.hasOwn(nullMask.value, "maskDataUrl"), "a null mask is treated as absent");

  const masked = await resolveEdit(validation, editMask, maskedPayload(fixtures));
  expect(masked.ok, `a valid mask is accepted: ${errorText(masked)}`);
  if (!masked.ok) {
    return;
  }

  const maskedReference = masked.value.referenceImages[0];
  const maskAlpha = await alphaChannel(masked.value.maskDataUrl ?? "");
  expect(masked.value.maskDataUrl?.startsWith("data:image/png;base64,"), "the normalized mask is a PNG data URL");
  expect(maskAlpha.length === REFERENCE_WIDTH * REFERENCE_HEIGHT, "the normalized mask keeps the reference size");
  expect(maskAlpha.filter((alpha) => alpha === 0).length === 2, "transparent and semi-transparent pixels both mark the area to edit");
  expect(maskAlpha.every((alpha) => alpha === 0 || alpha === 255), "the normalized mask only uses fully transparent or opaque pixels");

  const sentPixels = await sharp(dataUrlBytes(maskedReference?.dataUrl ?? "")).removeAlpha().raw().toBuffer();
  expect(sentPixels.equals(fixtures.referencePixels), "the masked reference is re-encoded as PNG without changing its pixels");
  expect(maskedReference?.fileName === "reference.png", "the masked reference file name follows the PNG format");
  expect(
    masked.value.referenceImages[1]?.dataUrl === fixtures.referencePngDataUrl && masked.value.referenceImages[1]?.fileName === "second.png",
    "other reference images are passed through untouched"
  );
  expect(masked.value.referenceImage === maskedReference, "the legacy single reference mirrors the first reference image");
  expect(masked.value.prompt === PROMPT && masked.value.count === 2, "mask handling preserves the rest of the edit input");

  const jpegReference = await resolveEdit(
    validation,
    editMask,
    maskedPayload(fixtures, {
      referenceImages: [{ dataUrl: fixtures.referenceJpegDataUrl, fileName: "photo.jpg" }, { dataUrl: fixtures.referencePngDataUrl }]
    })
  );
  expect(jpegReference.ok && jpegReference.value.referenceImages[0]?.fileName === "photo.png", `a JPEG reference can be masked: ${errorText(jpegReference)}`);
  expect(
    jpegReference.ok && jpegReference.value.referenceImages[0]?.dataUrl.startsWith("data:image/png;base64,"),
    "a JPEG reference is sent as PNG when a mask is present"
  );

  // Orientation=6 swaps the displayed axes: the file is 8x6 but users see and paint 6x8.
  const orientedMask = await pngDataUrl(maskImage(REFERENCE_HEIGHT, REFERENCE_WIDTH, (x, y) => (x === 0 && y === 0 ? 0 : 255)));
  const orientedReference = await resolveEdit(
    validation,
    editMask,
    maskedPayload(fixtures, {
      referenceImages: [{ dataUrl: fixtures.orientedReferenceJpegDataUrl, fileName: "rotated.jpg" }],
      maskDataUrl: orientedMask
    })
  );
  expect(orientedReference.ok, `a mask matching the EXIF-rotated size is accepted: ${errorText(orientedReference)}`);
  if (orientedReference.ok) {
    const orientedMetadata = await sharp(dataUrlBytes(orientedReference.value.referenceImages[0]?.dataUrl ?? "")).metadata();
    expect(
      orientedMetadata.width === REFERENCE_HEIGHT && orientedMetadata.height === REFERENCE_WIDTH,
      "the masked reference is re-encoded with the EXIF orientation applied"
    );
    expect(orientedReference.value.referenceImages[0]?.fileName === "rotated.png", "the rotated reference follows the PNG format");
  }
  await expectRejected(
    resolveEdit(
      validation,
      editMask,
      maskedPayload(fixtures, {
        referenceImages: [{ dataUrl: fixtures.orientedReferenceJpegDataUrl, fileName: "rotated.jpg" }],
        maskDataUrl: fixtures.maskDataUrl
      })
    ),
    "invalid_mask",
    "遮罩尺寸与参考图不一致"
  );

  const wrongSizeMask = await pngDataUrl(opaqueImage(REFERENCE_WIDTH + 1, REFERENCE_HEIGHT));
  await expectRejected(
    resolveEdit(validation, editMask, maskedPayload(fixtures, { maskDataUrl: wrongSizeMask })),
    "invalid_mask",
    "遮罩尺寸与参考图不一致，请重新绘制遮罩。"
  );
  await expectRejected(
    resolveEdit(validation, editMask, maskedPayload(fixtures, { maskDataUrl: fixtures.opaqueMaskDataUrl })),
    "invalid_mask_empty",
    "请先涂抹需要编辑的区域。"
  );

  const jpegMask = fixtures.referenceJpegDataUrl.replace("data:image/jpeg;base64,", "data:image/png;base64,");
  await expectRejected(
    resolveEdit(validation, editMask, maskedPayload(fixtures, { maskDataUrl: jpegMask })),
    "invalid_mask",
    "遮罩无法读取"
  );
  await expectRejected(
    resolveEdit(validation, editMask, maskedPayload(fixtures, { maskDataUrl: "data:image/png;base64,bm90LWFuLWltYWdl" })),
    "invalid_mask",
    "遮罩无法读取"
  );
  await expectRejected(
    resolveEdit(validation, editMask, maskedPayload(fixtures, { maskDataUrl: fixtures.referenceJpegDataUrl })),
    "invalid_mask",
    "PNG"
  );
  await expectRejected(
    resolveEdit(validation, editMask, maskedPayload(fixtures, { maskDataUrl: 42 })),
    "invalid_mask",
    "PNG"
  );

  const oversizedMask = await pngDataUrl(opaqueImage(editMask.MAX_EDIT_MASK_DIMENSION + 1, 1));
  await expectRejected(
    resolveEdit(validation, editMask, maskedPayload(fixtures, { maskDataUrl: oversizedMask })),
    "invalid_mask",
    `${editMask.MAX_EDIT_MASK_DIMENSION}px`
  );

  const withoutReference = validation.parseEditPayload({
    prompt: PROMPT,
    size: { width: 1024, height: 1024 },
    maskDataUrl: fixtures.maskDataUrl
  });
  expect(!withoutReference.ok && withoutReference.error.error.code === "invalid_mask", "a mask without reference images is rejected");
  expect(
    withoutReference.ok || withoutReference.error.error.message === "遮罩必须与参考图像一起提供。",
    "a mask without reference images explains the requirement"
  );
}

async function smokeOpenAIProviderMultipart(
  fixtures: SmokeFixtures,
  provider: { edit(input: EditImageProviderInput, signal?: AbortSignal): Promise<unknown> }
): Promise<void> {
  const referenceImages = [
    { dataUrl: fixtures.referenceJpegDataUrl, fileName: "photo.jpg" },
    { dataUrl: fixtures.referencePngDataUrl }
  ];
  const base: Omit<EditImageProviderInput, "referenceImages"> = {
    originalPrompt: PROMPT,
    presetId: "none",
    prompt: PROMPT,
    size: { width: 1024, height: 1024 },
    sizeApiValue: "1024x1024",
    quality: "auto",
    outputFormat: "png",
    count: 1
  };

  capturedRequests.length = 0;
  await provider.edit({ ...base, referenceImages });
  const plainRequest = capturedRequests[0];
  expect(capturedRequests.length === 1 && Boolean(plainRequest), "an edit without a mask reaches the provider once");
  expect(plainRequest?.files.map((file) => file.field).join(",") === "image[],image[]", "edits without a mask only upload reference images");
  expect(plainRequest?.files[0]?.bytes.equals(dataUrlBytes(fixtures.referenceJpegDataUrl)) && plainRequest?.files[0]?.type === "image/jpeg", "edits without a mask send reference images unchanged");

  capturedRequests.length = 0;
  await provider.edit({ ...base, referenceImages, maskDataUrl: fixtures.maskDataUrl });
  const maskedRequest = capturedRequests[0];
  expect(capturedRequests.length === 1 && Boolean(maskedRequest), "an edit with a mask reaches the provider once");
  expect(maskedRequest?.files.map((file) => file.field).join(",") === "image[],image[],mask", "the mask is uploaded as its own multipart field");

  const mask = maskedRequest?.files.find((file) => file.field === "mask");
  const maskMetadata = mask ? await sharp(mask.bytes).metadata() : undefined;
  expect(mask?.fileName === "mask.png" && mask?.type === "image/png", "the mask is uploaded as a PNG file");
  expect(maskMetadata?.format === "png" && maskMetadata.width === REFERENCE_WIDTH && maskMetadata.height === REFERENCE_HEIGHT, "the uploaded mask is a PNG the size of the reference");
  expect(maskedRequest?.fields.mask === undefined, "the mask is never sent as a plain form field");
  expect(
    plainRequest?.fields.model === "gpt-image-2" && maskedRequest?.fields.model === "gpt-image-2" && plainRequest?.fields.prompt === PROMPT && maskedRequest?.fields.prompt === PROMPT,
    "other edit parameters are unchanged by the mask"
  );
  expect(
    JSON.stringify(Object.keys(plainRequest?.fields ?? {}).sort()) === JSON.stringify(Object.keys(maskedRequest?.fields ?? {}).sort()),
    "a mask adds no form fields"
  );
}

async function smokeCodexRequestBody(
  fixtures: SmokeFixtures,
  codexImageProvider: typeof import("../infrastructure/providers/codex-image-provider.js")
): Promise<void> {
  const base = {
    originalPrompt: PROMPT,
    presetId: "none",
    prompt: PROMPT,
    size: { width: 1024, height: 1024 },
    sizeApiValue: "1024x1024",
    quality: "auto",
    outputFormat: "png",
    count: 1,
    referenceImages: [{ dataUrl: fixtures.referencePngDataUrl }]
  } as const;
  const maskDataUrl = await pngDataUrl(maskImage(REFERENCE_WIDTH, REFERENCE_HEIGHT, () => 0));

  const plainBody = codexImageProvider.createCodexResponsesRequestBody({ ...base, referenceImages: [...base.referenceImages] });
  const plainTool = toolOf(plainBody);
  expect(!Object.hasOwn(plainTool, "input_image_mask"), "Codex requests without a mask omit the mask field");
  expect(contentTypesOf(plainBody) === "input_text,input_image", "Codex requests without a mask only send the prompt and the reference image");

  const maskedBody = codexImageProvider.createCodexResponsesRequestBody({ ...base, referenceImages: [...base.referenceImages], maskDataUrl });
  const maskedTool = toolOf(maskedBody);
  expect((maskedTool.input_image_mask as { image_url?: string } | undefined)?.image_url === maskDataUrl, "the Codex tool carries the mask as input_image_mask.image_url");
  expect(contentTypesOf(maskedBody) === "input_text,input_image", "the Codex mask is attached to the tool, not to the message content");
  expect(maskedTool.action === "edit", "a masked edit stays an edit for Codex");
}

async function smokeGenerationRecords(
  fixtures: SmokeFixtures,
  app: { request(path: string, init?: RequestInit): Response | Promise<Response> },
  generationTasks: typeof import("../domain/generation/generation-tasks.js"),
  database: typeof import("../infrastructure/database.js"),
  schema: typeof import("../infrastructure/schema.js")
): Promise<void> {
  const wrongSizeMask = await pngDataUrl(opaqueImage(REFERENCE_WIDTH + 1, REFERENCE_HEIGHT));

  const rejectedResponse = await postEdit(app, maskedPayload(fixtures, { clientRequestId: "mask-smoke-rejected", maskDataUrl: wrongSizeMask }));
  const rejectedBody = (await rejectedResponse.json()) as { error: ErrorResponseBody["error"] };
  expect(rejectedResponse.status === 400 && rejectedBody.error.code === "invalid_mask", "the edit route rejects a mismatched mask with 400 invalid_mask");
  expect(generationTasks.readGenerationTaskRecord("mask-smoke-rejected") === undefined, "a rejected mask creates no generation record");

  const plainResponse = await postEdit(app, editPayload(fixtures, { clientRequestId: "mask-smoke-plain", count: 2 }));
  const plainRunning = ((await plainResponse.json()) as { record: GenerationRecord }).record;
  expect(plainResponse.status === 200 && plainRunning.status === "running" && plainRunning.maskUsed === false, "a plain edit reports no mask while running");

  const maskedResponse = await postEdit(app, maskedPayload(fixtures, { clientRequestId: "mask-smoke-masked", count: 2 }));
  const maskedRunning = ((await maskedResponse.json()) as { record: GenerationRecord }).record;
  expect(maskedResponse.status === 200 && maskedRunning.status === "running" && maskedRunning.maskUsed === true, "a masked edit reports mask usage while running");
  expect(typeof maskedRunning.maskAssetId === "string" && maskedRunning.maskAssetId.length > 0, "a masked edit reports its stored mask asset id while running");
  expect(plainRunning.maskAssetId === undefined, "a plain edit has no mask asset id");

  const plainRecord = await waitForTerminalRecord(generationTasks, plainRunning.id);
  const maskedRecord = await waitForTerminalRecord(generationTasks, maskedRunning.id);
  expect(plainRecord.status === "succeeded" && plainRecord.outputs.length === 2, "a plain edit still succeeds end to end");
  expect(maskedRecord.status === "succeeded" && maskedRecord.outputs.length === 2, "a masked edit succeeds end to end");
  expect(maskedRecord.maskUsed === true && plainRecord.maskUsed === false, "finished records report whether a mask was used");
  expect(maskedRecord.mode === "edit" && maskedRecord.referenceAssetIds?.length === 2, "a masked edit keeps its reference assets");

  const maskedRow = database.db.select().from(schema.generationRecords).where(eq(schema.generationRecords.id, "mask-smoke-masked")).get();
  expect(maskedRow?.maskUsed === 1, "mask usage is stored on the generation record");
  expect(typeof maskedRow?.maskAssetId === "string" && maskedRow.maskAssetId.length > 0, "the normalized mask is stored as an asset");
  const maskAssetRow = maskedRow?.maskAssetId
    ? database.db.select().from(schema.assets).where(eq(schema.assets.id, maskedRow.maskAssetId)).get()
    : undefined;
  expect(
    maskAssetRow?.mimeType === "image/png" && maskAssetRow.width === REFERENCE_WIDTH && maskAssetRow.height === REFERENCE_HEIGHT,
    "the stored mask asset is a PNG the size of the reference image"
  );
  expect(database.db.select().from(schema.generationRecords).where(eq(schema.generationRecords.id, "mask-smoke-plain")).get()?.maskUsed === null, "records without a mask are stored like records that predate mask editing");
  expect(database.db.select().from(schema.generationRecords).where(eq(schema.generationRecords.id, "mask-smoke-plain")).get()?.maskAssetId === null, "records without a mask store no mask asset id");

  const maskResponse = await app.request(`/api/generations/${maskedRunning.id}/mask`);
  const maskBody = (await maskResponse.json()) as { maskDataUrl?: string };
  expect(maskResponse.status === 200 && maskBody.maskDataUrl?.startsWith("data:image/png;base64,"), "the mask endpoint returns a PNG data URL");
  const returnedMaskMetadata = maskBody.maskDataUrl ? await sharp(dataUrlBytes(maskBody.maskDataUrl)).metadata() : undefined;
  expect(
    returnedMaskMetadata?.width === REFERENCE_WIDTH && returnedMaskMetadata.height === REFERENCE_HEIGHT,
    "the returned mask keeps the reference dimensions"
  );

  const plainMaskResponse = await app.request(`/api/generations/${plainRunning.id}/mask`);
  const plainMaskBody = (await plainMaskResponse.json()) as { error: ErrorResponseBody["error"] };
  expect(
    plainMaskResponse.status === 404 && plainMaskBody.error.code === "mask_not_found",
    "records without a mask report mask_not_found"
  );
  const unknownMaskResponse = await app.request("/api/generations/mask-smoke-unknown/mask");
  expect(
    unknownMaskResponse.status === 404 && ((await unknownMaskResponse.json()) as { error: ErrorResponseBody["error"] }).error.code === "mask_not_found",
    "unknown generation records report mask_not_found"
  );

  const missingReferences = await postEdit(app, { prompt: PROMPT, size: { width: 1024, height: 1024 } });
  expect(missingReferences.status === 400 && ((await missingReferences.json()) as { error: ErrorResponseBody["error"] }).error.code === "unsupported_provider_behavior", "edit requests without references keep their existing error");

  const maskWithoutReferences = await postEdit(app, { prompt: PROMPT, size: { width: 1024, height: 1024 }, maskDataUrl: fixtures.maskDataUrl, referenceImages: [] });
  expect(maskWithoutReferences.status === 400 && ((await maskWithoutReferences.json()) as { error: ErrorResponseBody["error"] }).error.code === "invalid_mask", "a mask with an empty reference list reports an invalid mask");
}

async function createFixtures(): Promise<SmokeFixtures> {
  const reference = await opaqueImage(REFERENCE_WIDTH, REFERENCE_HEIGHT);
  const referencePixels = await reference.clone().removeAlpha().raw().toBuffer();
  return {
    referencePngDataUrl: await pngDataUrl(reference.clone()),
    referenceJpegDataUrl: `data:image/jpeg;base64,${(await reference.clone().jpeg().toBuffer()).toString("base64")}`,
    orientedReferenceJpegDataUrl: `data:image/jpeg;base64,${(await reference.clone().jpeg().withMetadata({ orientation: 6 }).toBuffer()).toString("base64")}`,
    referencePixels,
    maskDataUrl: await pngDataUrl(maskImage(REFERENCE_WIDTH, REFERENCE_HEIGHT, (x, y) => (y === 1 && x === 2 ? 0 : y === 1 && x === 3 ? 128 : 255))),
    opaqueMaskDataUrl: await pngDataUrl(opaqueImage(REFERENCE_WIDTH, REFERENCE_HEIGHT))
  };
}

function editPayload(fixtures: SmokeFixtures, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    prompt: PROMPT,
    size: { width: 1024, height: 1024 },
    count: 2,
    referenceImages: [
      { dataUrl: fixtures.referencePngDataUrl, fileName: "reference.png" },
      { dataUrl: fixtures.referencePngDataUrl, fileName: "second.png" }
    ],
    ...overrides
  };
}

function maskedPayload(fixtures: SmokeFixtures, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return editPayload(fixtures, { maskDataUrl: fixtures.maskDataUrl, ...overrides });
}

async function resolveEdit(
  validation: ValidationModules[0],
  editMask: ValidationModules[1],
  payload: unknown
): Promise<ParseResult<EditImageProviderInput>> {
  const parsed = validation.parseEditPayload(payload);
  return parsed.ok ? editMask.resolveEditMask(parsed.value) : parsed;
}

async function expectRejected(resultPromise: Promise<ParseResult<EditImageProviderInput>>, code: string, messagePart: string): Promise<void> {
  const result = await resultPromise;
  expect(!result.ok && result.error.error.code === code, `expected ${code}, got ${errorText(result)}`);
  expect(result.ok || result.error.error.message.includes(messagePart), `expected message to contain "${messagePart}", got ${errorText(result)}`);
}

function errorText(result: ParseResult<EditImageProviderInput>): string {
  return result.ok ? "ok" : `${result.error.error.code}: ${result.error.error.message}`;
}

function opaqueImage(width: number, height: number): sharp.Sharp {
  return maskImage(width, height, () => 255);
}

function maskImage(width: number, height: number, alphaAt: (x: number, y: number) => number): sharp.Sharp {
  return sharp(maskPixels(width, height, alphaAt), { raw: { width, height, channels: 4 } });
}

function maskPixels(width: number, height: number, alphaAt: (x: number, y: number) => number): Buffer {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      data[offset] = x * 25;
      data[offset + 1] = y * 40;
      data[offset + 2] = (x + y) * 9;
      data[offset + 3] = alphaAt(x, y);
    }
  }
  return data;
}

async function pngDataUrl(image: sharp.Sharp): Promise<string> {
  return `data:image/png;base64,${(await image.png().toBuffer()).toString("base64")}`;
}

function dataUrlBytes(dataUrl: string): Buffer {
  return Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
}

async function alphaChannel(dataUrl: string): Promise<Buffer> {
  return sharp(dataUrlBytes(dataUrl)).ensureAlpha().extractChannel(3).raw().toBuffer();
}

function toolOf(body: Record<string, unknown>): Record<string, unknown> {
  const tools = body.tools as Array<Record<string, unknown>>;
  return tools[0] ?? {};
}

function contentTypesOf(body: Record<string, unknown>): string {
  const message = (body.input as Array<{ content: Array<{ type: string }> }>)[0];
  return (message?.content ?? []).map((item) => item.type).join(",");
}

async function postEdit(app: { request(path: string, init?: RequestInit): Response | Promise<Response> }, payload: unknown): Promise<Response> {
  return app.request("/api/images/edit", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
}

async function waitForTerminalRecord(
  generationTasks: typeof import("../domain/generation/generation-tasks.js"),
  generationId: string
): Promise<GenerationRecord> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const record = generationTasks.readGenerationTaskRecord(generationId);
    if (record && record.status !== "pending" && record.status !== "running") {
      return record;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Generation ${generationId} did not finish.`);
}

/** Serves the OpenAI-compatible `images/edits` endpoint and records every multipart request. */
async function startFakeOpenAIServer(): Promise<Server> {
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(Buffer.from(chunk));
      }

      const form = await new Response(Buffer.concat(chunks), {
        headers: { "content-type": request.headers["content-type"] ?? "" }
      }).formData();
      const captured: CapturedMultipartRequest = { fields: {}, files: [] };
      const parts: Array<[string, string | File]> = [];
      // The Node FormData type has no iterator, so the parts are collected through forEach.
      form.forEach((value, field) => parts.push([field, value]));
      for (const [field, value] of parts) {
        if (typeof value === "string") {
          captured.fields[field] = value;
        } else {
          captured.files.push({
            field,
            fileName: value.name,
            type: value.type,
            bytes: Buffer.from(await value.arrayBuffer())
          });
        }
      }
      capturedRequests.push(captured);

      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ b64_json: tinyPngBase64 }] }));
    })().catch((error: unknown) => {
      response.writeHead(500, { "content-type": "text/plain" });
      response.end(error instanceof Error ? error.message : String(error));
    });
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  return server;
}

function fakeOpenAIBaseUrl(): string {
  const address = fakeOpenAIServer?.address();
  if (!address || typeof address === "string") {
    throw new Error("Fake OpenAI server is not listening.");
  }
  return `http://127.0.0.1:${address.port}`;
}

async function closeFakeOpenAIServer(): Promise<void> {
  const server = fakeOpenAIServer;
  fakeOpenAIServer = undefined;
  if (server) {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
}

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

await main();
