import { mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentSelectedCanvasReference, AgentServerEvent, GenerationPlan } from "../domain/contracts.js";
import type { EditImageProviderInput, ImageProvider, ImageProviderInput, ProviderResult } from "../infrastructure/providers/image-provider.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const dataDir = resolve(repoRoot, ".codex-temp", `agent-executor-smoke-${process.pid}-${Date.now()}`);
process.env.DATA_DIR = dataDir;
process.env.SQLITE_JOURNAL_MODE = "DELETE";
process.env.SQLITE_LOCKING_MODE = "EXCLUSIVE";

mkdirSync(dataDir, { recursive: true });

let executeGenerationPlan: typeof import("../domain/agent/executor.js").executeGenerationPlan;
let isExecutableGenerationPlan: typeof import("../domain/agent/executor.js").isExecutableGenerationPlan;

const tinyPngBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";

async function main(): Promise<void> {
  try {
    const [executorModule, { closeDatabase }, imageGeneration] = await Promise.all([
      import("../domain/agent/executor.js"),
      import("../infrastructure/database.js"),
      import("../domain/generation/image-generation.js")
    ]);
    executeGenerationPlan = executorModule.executeGenerationPlan;
    isExecutableGenerationPlan = executorModule.isExecutableGenerationPlan;

    try {
      const successProvider = new FakeImageProvider();
      const events: AgentServerEvent[] = [];
      const success = await executeGenerationPlan({
        plan: planFixture(),
        selectedReferences: [],
        mode: "execute",
        provider: successProvider,
        requestId: "smoke-execute",
        runId: "run-smoke",
        signal: new AbortController().signal,
        isRunActive: () => true,
        sendEvent: (event) => events.push(event)
      });

      expect(success.status === "succeeded", "DAG execution succeeds");
      expect(success.plan.jobs.every((job) => job.status === "succeeded"), "all jobs are marked succeeded");
      expect(successProvider.generateCalls === 1, "anchor job uses text-to-image generation");
      expect(successProvider.editCalls === 1, "downstream generated reference uses edit generation");
      expect(events.filter((event) => event.type === "asset_preview").length === 2, "each generated asset emits a preview");

      const selectedAssetId = success.plan.jobs[0]?.outputs[0]?.asset?.id;
      expect(selectedAssetId, "successful fixture creates a stored asset for selected reference checks");
      const selectedProvider = new FakeImageProvider();
      const selectedReference = {
        id: "selected-1",
        assetId: `asset:${selectedAssetId}`,
        label: "Selected fixture"
      } satisfies AgentSelectedCanvasReference;
      const selectedReferencePlan = selectedReferencePlanFixture(`asset:${selectedAssetId}`);
      const selectedReferenceRun = await executeGenerationPlan({
        plan: selectedReferencePlan,
        selectedReferences: [selectedReference],
        mode: "execute",
        provider: selectedProvider,
        requestId: "smoke-selected-reference",
        runId: "run-selected-reference",
        signal: new AbortController().signal,
        isRunActive: () => true,
        sendEvent: () => undefined
      });
      expect(selectedReferenceRun.status === "succeeded", "selected references with tldraw asset: prefix resolve to stored assets");
      expect(selectedProvider.editCalls === 1, "selected reference run uses edit generation");

      const localSelectedProvider = new FakeImageProvider();
      const localSelectedReference = {
        id: "selected-local-1",
        assetId: "local-only-reference",
        label: "Local canvas image",
        mimeType: "image/png",
        dataUrl: `data:image/png;base64,${tinyPngBase64}`
      } satisfies AgentSelectedCanvasReference;
      const localSelectedReferenceRun = await executeGenerationPlan({
        plan: selectedReferencePlanFixture("local-only-reference"),
        selectedReferences: [localSelectedReference],
        mode: "execute",
        provider: localSelectedProvider,
        requestId: "smoke-local-selected-reference",
        runId: "run-local-selected-reference",
        signal: new AbortController().signal,
        isRunActive: () => true,
        sendEvent: () => undefined
      });
      expect(localSelectedReferenceRun.status === "succeeded", "selected references with local-only asset ids are persisted before edit generation");
      expect(localSelectedProvider.editCalls === 1, "local-only selected reference run still uses edit generation");

      const multiSelectedProvider = new FakeImageProvider();
      const multiSelectedRun = await executeGenerationPlan({
        plan: multiSelectedReferencePlanFixture(),
        selectedReferences: [
          localSelectedReference,
          {
            id: "selected-local-2",
            assetId: "local-only-reference-2",
            label: "Second local canvas image",
            mimeType: "image/png",
            dataUrl: `data:image/png;base64,${tinyPngBase64}`
          }
        ],
        mode: "execute",
        provider: multiSelectedProvider,
        requestId: "smoke-multi-selected-reference",
        runId: "run-multi-selected-reference",
        signal: new AbortController().signal,
        isRunActive: () => true,
        sendEvent: () => undefined
      });
      expect(multiSelectedRun.status === "succeeded", "multiple independent selected-reference jobs succeed");
      expect(multiSelectedProvider.generateCalls === 0, "multiple selected-reference jobs do not call text generation");
      expect(multiSelectedProvider.editCalls === 2, "multiple selected-reference jobs each use edit generation");

      const arbitraryCountProvider = new FakeImageProvider();
      const arbitraryCountPlan = arbitraryCountPlanFixture();
      expect(isExecutableGenerationPlan(arbitraryCountPlan), "single agent job can request an arbitrary count up to the plan cap");
      const arbitraryCountRun = await executeGenerationPlan({
        plan: arbitraryCountPlan,
        selectedReferences: [],
        mode: "execute",
        provider: arbitraryCountProvider,
        requestId: "smoke-arbitrary-count",
        runId: "run-arbitrary-count",
        signal: new AbortController().signal,
        isRunActive: () => true,
        sendEvent: () => undefined
      });
      expect(arbitraryCountRun.status === "succeeded", "arbitrary-count agent job succeeds");
      expect(arbitraryCountProvider.generateCalls === 9, "arbitrary-count agent job is fanned out by the generation runner");
      expect(arbitraryCountRun.plan.jobs[0]?.outputs.length === 9, "arbitrary-count agent job preserves all outputs on one job");

      const retryProvider = new FakeImageProvider();
      const retryPlan = clonePlan(success.plan);
      const finalJob = retryPlan.jobs.find((job) => job.id === "final_scene");
      expect(finalJob, "retry fixture includes final job");
      finalJob.status = "failed";
      finalJob.outputs = [];
      finalJob.error = "retry me";
      retryPlan.status = "partial";

      const retry = await executeGenerationPlan({
        plan: retryPlan,
        selectedReferences: [],
        mode: "retry_failed",
        provider: retryProvider,
        requestId: "smoke-retry",
        runId: "run-retry",
        signal: new AbortController().signal,
        isRunActive: () => true,
        sendEvent: () => undefined
      });
      expect(retry.status === "succeeded", "retry_failed recovers failed downstream job");
      expect(retryProvider.generateCalls === 0, "retry keeps succeeded upstream anchor");
      expect(retryProvider.editCalls === 1, "retry reruns failed downstream job");

      const partialProvider = new FakeImageProvider({ failFirstGenerateCall: true });
      const partialPlan = planFixture("plan-partial", [
        jobFixture({ id: "partial_batch", count: 2, prompt: "Create two images, one may fail." })
      ]);
      const partial = await executeGenerationPlan({
        plan: partialPlan,
        selectedReferences: [],
        mode: "execute",
        provider: partialProvider,
        requestId: "smoke-partial",
        runId: "run-partial",
        signal: new AbortController().signal,
        isRunActive: () => true,
        sendEvent: () => undefined
      });
      const partialJob = partial.plan.jobs[0];
      expect(partial.status === "partial", "a partially successful batch reports partial");
      expect(partialProvider.generateCalls === 2, "partial batch calls the provider once per requested image");
      expect(
        partialJob?.outputs.filter((output) => output.status === "succeeded" && output.asset).length === 1,
        "partial batch keeps the successful image"
      );
      expect(Boolean(partialJob?.error), "partial batch keeps a retryable warning");

      const partialRetryProvider = new FakeImageProvider();
      const partialRetry = await executeGenerationPlan({
        plan: partial.plan,
        selectedReferences: [],
        mode: "retry_failed",
        provider: partialRetryProvider,
        requestId: "smoke-partial-retry",
        runId: "run-partial-retry",
        signal: new AbortController().signal,
        isRunActive: () => true,
        sendEvent: () => undefined
      });
      const partialRetryJob = partialRetry.plan.jobs[0];
      expect(partialRetry.status === "succeeded", "retrying a partial job can complete the plan");
      expect(partialRetryProvider.generateCalls === 1, "partial retry only requests the missing image");
      expect(
        partialRetryJob?.outputs.filter((output) => output.status === "succeeded" && output.asset).length === 2,
        "partial retry keeps the old success and adds the missing image"
      );

      const partialWithoutErrorPlan = clonePlan(partial.plan);
      const partialWithoutErrorJob = partialWithoutErrorPlan.jobs[0];
      expect(partialWithoutErrorJob, "partial fixture includes its batch job");
      partialWithoutErrorJob.error = undefined;
      const partialWithoutErrorProvider = new FakeImageProvider();
      const partialWithoutErrorRetry = await executeGenerationPlan({
        plan: partialWithoutErrorPlan,
        selectedReferences: [],
        mode: "retry_failed",
        provider: partialWithoutErrorProvider,
        requestId: "smoke-partial-missing-without-error",
        runId: "run-partial-missing-without-error",
        signal: new AbortController().signal,
        isRunActive: () => true,
        sendEvent: () => undefined
      });
      expect(
        partialWithoutErrorRetry.status === "succeeded",
        "retry fills missing slots even when the partial job has no error string"
      );
      expect(
        partialWithoutErrorProvider.generateCalls === 1,
        "retry without an error string still only requests the missing image"
      );

      await smokeManualGenerationRecords(imageGeneration);

      const failedProvider = new FakeImageProvider({ failGenerate: true });
      const blocked = await executeGenerationPlan({
        plan: planFixture("plan-blocked"),
        selectedReferences: [],
        mode: "execute",
        provider: failedProvider,
        requestId: "smoke-blocked",
        runId: "run-blocked",
        signal: new AbortController().signal,
        isRunActive: () => true,
        sendEvent: () => undefined
      });
      expect(blocked.status === "failed", "failed upstream plan reports failed");
      expect(blocked.plan.jobs.find((job) => job.id === "final_scene")?.status === "blocked", "downstream job is blocked");

      await smokeCascadingBlockedJobs();
      await smokeCyclicDependenciesAreBlocked();
      await smokeExecutablePlanValidation();
      await smokeCancelledRunEmitsNoFailureEvents();
    } finally {
      closeDatabase();
    }

    console.log("agent executor smoke checks passed");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function smokeCascadingBlockedJobs(): Promise<void> {
  const chainPlan = planFixture("plan-cascade", [
    jobFixture({ id: "anchor_a", role: "character_anchor", prompt: "Create one anchor." }),
    // The dependent job is listed before its own upstream job, so blocking needs more than one pass.
    jobFixture({
      id: "scene_c",
      prompt: "Create one scene from scene_b.",
      references: [{ kind: "generated_output", usage: "character", jobId: "scene_b" }]
    }),
    jobFixture({
      id: "scene_b",
      prompt: "Create one scene from anchor_a.",
      references: [{ kind: "generated_output", usage: "character", jobId: "anchor_a" }]
    })
  ], [
    { fromJobId: "anchor_a", toJobId: "scene_b" },
    { fromJobId: "scene_b", toJobId: "scene_c" }
  ]);
  const provider = new FakeImageProvider({ failGenerate: true });
  const cascadeRun = executeGenerationPlan({
    plan: chainPlan,
    selectedReferences: [],
    mode: "execute",
    provider,
    requestId: "smoke-cascade",
    runId: "run-cascade",
    signal: new AbortController().signal,
    isRunActive: () => true,
    sendEvent: () => undefined
  });
  const cascadeResult = await cascadeRun;
  {
    expect(cascadeResult.status === "failed", "cascading failure reports failed");
    const statusOf = (jobId: string): string | undefined => cascadeResult.plan.jobs.find((job) => job.id === jobId)?.status;
    expect(statusOf("anchor_a") === "failed", "cascading failure keeps the failed upstream job failed");
    expect(statusOf("scene_b") === "blocked", "direct dependent of a failed job is blocked");
    expect(statusOf("scene_c") === "blocked", "transitive dependent is blocked even when listed before its upstream job");
    expect(!cascadeResult.plan.jobs.some((job) => job.status === "queued"), "no job is left waiting forever");
  }
}

async function smokeCyclicDependenciesAreBlocked(): Promise<void> {
  const cyclicPlan = planFixture("plan-cycle", [
    jobFixture({ id: "cycle_a", prompt: "Create one image." }),
    jobFixture({ id: "cycle_b", prompt: "Create one image." })
  ], [
    { fromJobId: "cycle_a", toJobId: "cycle_b" },
    { fromJobId: "cycle_b", toJobId: "cycle_a" }
  ]);
  const provider = new FakeImageProvider();
  const cyclicRun = executeGenerationPlan({
    plan: cyclicPlan,
    selectedReferences: [],
    mode: "execute",
    provider,
    requestId: "smoke-cycle",
    runId: "run-cycle",
    signal: new AbortController().signal,
    isRunActive: () => true,
    sendEvent: () => undefined
  });
  const cyclicResult = await cyclicRun;
  {
    expect(cyclicResult.status === "failed", "cyclic plan reports failed instead of succeeded");
    expect(cyclicResult.plan.jobs.every((job) => job.status === "blocked"), "jobs in a dependency cycle are blocked");
    expect(provider.generateCalls === 0, "cyclic plan never calls the provider");
  }
}

async function smokeExecutablePlanValidation(): Promise<void> {
  const valid = planFixture();
  expect(isExecutableGenerationPlan(valid), "well-formed plan is executable");
  expect(isExecutableGenerationPlan(planFixture("plan-ok", [jobFixture({ id: "a" }), jobFixture({ id: "b" })])), "distinct job ids are executable");
  expect(!isExecutableGenerationPlan(planFixture("plan-empty", [], [])), "plan without jobs is not executable");
  expect(
    !isExecutableGenerationPlan(planFixture("plan-dup", [jobFixture({ id: "same" }), jobFixture({ id: "same" })])),
    "duplicate job ids are not executable"
  );
  expect(
    !isExecutableGenerationPlan(planFixture("plan-edge", [jobFixture()], [{ fromJobId: "final_image", toJobId: "missing_job" }])),
    "edge to an unknown job is not executable"
  );
  expect(
    !isExecutableGenerationPlan(planFixture("plan-edge", [jobFixture()], [{ fromJobId: "missing_job", toJobId: "final_image" }])),
    "edge from an unknown job is not executable"
  );
  expect(
    !isExecutableGenerationPlan(
      planFixture("plan-ref", [
        jobFixture({ references: [{ kind: "generated_output", usage: "style", jobId: "missing_job" }] })
      ])
    ),
    "generated-output reference to an unknown job is not executable"
  );
  expect(
    !isExecutableGenerationPlan(planFixture("plan-self", [jobFixture({ references: [{ kind: "generated_output", usage: "style", jobId: "final_image" }] })])),
    "job that depends on its own output is not executable"
  );

  const rejected = executeGenerationPlan({
    plan: planFixture("plan-rejected", [], []),
    selectedReferences: [],
    mode: "execute",
    provider: new FakeImageProvider(),
    requestId: "smoke-invalid-plan",
    runId: "run-invalid-plan",
    signal: new AbortController().signal,
    isRunActive: () => true,
    sendEvent: () => undefined
  });

  let rejection: unknown;
  try {
    await rejected;
  } catch (error) {
    rejection = error;
  }

  expect(rejection instanceof Error && /not valid for execution/u.test(rejection.message), "invalid plan is rejected before execution");
}

async function smokeCancelledRunEmitsNoFailureEvents(): Promise<void> {
  const controller = new AbortController();
  let runActive = true;
  let providerStarted: (() => void) | undefined;
  const providerStartedPromise = new Promise<void>((resolveStarted) => {
    providerStarted = resolveStarted;
  });
  const events: AgentServerEvent[] = [];
  const pending = executeGenerationPlan({
    plan: planFixture("plan-cancel"),
    selectedReferences: [],
    mode: "execute",
    provider: new BlockingImageProvider(),
    requestId: "smoke-cancel",
    runId: "run-cancel",
    signal: controller.signal,
    isRunActive: () => runActive,
    sendEvent: (event) => {
      if (event.type === "tool_call" && event.phase === "started") {
        providerStarted?.();
      }

      events.push(event);
    }
  });

  await providerStartedPromise;
  runActive = false;
  controller.abort("client_cancelled");
  const result = await pending;
  expect(result.status === "cancelled", "cancelled run reports cancelled");
  expect(!events.some((event) => event.type === "tool_call" && event.phase === "failed"), "no tool failure is reported after the run was cancelled");
  expect(!events.some((event) => event.type === "job_failed"), "no job failure is reported after the run was cancelled");
}

// Stays in flight until the run signal aborts, like a provider request that is still running.
class BlockingImageProvider implements ImageProvider {
  async generate(_input: ImageProviderInput, signal?: AbortSignal): Promise<ProviderResult> {
    return waitForAbort(signal);
  }

  async edit(_input: EditImageProviderInput, signal?: AbortSignal): Promise<ProviderResult> {
    return waitForAbort(signal);
  }
}

function waitForAbort(signal?: AbortSignal): Promise<ProviderResult> {
  return new Promise((_resolve, reject) => {
    const abort = (): void => reject(new DOMException("Agent run was cancelled.", "AbortError"));
    if (signal?.aborted) {
      abort();
      return;
    }

    signal?.addEventListener("abort", abort, { once: true });
  });
}

class FakeImageProvider implements ImageProvider {
  generateCalls = 0;
  editCalls = 0;
  private failedGenerateOnce = false;

  constructor(private readonly options: { failGenerate?: boolean; failFirstGenerateCall?: boolean } = {}) {}

  async generate(input: ImageProviderInput): Promise<ProviderResult> {
    this.generateCalls += 1;
    if (this.options.failGenerate) {
      throw new Error("fake text generation failed");
    }
    if (this.options.failFirstGenerateCall && !this.failedGenerateOnce) {
      this.failedGenerateOnce = true;
      throw new Error("fake partial generation failed");
    }

    return providerResult(input.sizeApiValue);
  }

  async edit(input: EditImageProviderInput): Promise<ProviderResult> {
    this.editCalls += 1;
    expect(input.referenceImages.length > 0, "edit generation receives references");
    return providerResult(input.sizeApiValue);
  }
}

async function smokeManualGenerationRecords(imageGeneration: typeof import("../domain/generation/image-generation.js")): Promise<void> {
  const input = imageProviderInputFixture({ clientRequestId: "manual-smoke-running" });
  const running = imageGeneration.createRunningTextToImageGeneration(input);
  expect(running.id === "manual-smoke-running", "manual running generation preserves clientRequestId");
  expect(running.status === "running", "manual generation starts as running");
  expect(running.outputs.length === 0, "manual running generation has no outputs yet");
  expect(imageGeneration.getGenerationRecord(running.id)?.status === "running", "manual running generation is persisted");

  const completed = await imageGeneration.finishTextToImageGeneration(
    running.id,
    input,
    new FakeImageProvider(),
    new AbortController().signal
  );
  expect(completed.id === running.id, "manual generation completes the same record");
  expect(completed.status === "succeeded", "manual generation can complete asynchronously");
  expect(completed.outputs.length === 1 && completed.outputs[0]?.asset, "manual generation stores the generated asset");

  const referenceInput = editImageProviderInputFixture({ clientRequestId: "manual-smoke-reference" });
  const referenceRunning = await imageGeneration.createRunningReferenceImageGeneration(referenceInput);
  expect(referenceRunning.record.id === "manual-smoke-reference", "manual reference generation preserves clientRequestId");
  expect(referenceRunning.record.mode === "edit", "manual reference generation is stored as edit mode");
  expect(referenceRunning.record.referenceAssetIds?.length === 1, "manual reference generation persists reference asset IDs");
  expect(referenceRunning.record.outputs.length === 0, "manual running reference generation has no outputs yet");

  const referenceProvider = new FakeImageProvider();
  const referenceCompleted = await imageGeneration.finishReferenceImageGeneration(
    referenceRunning.record.id,
    referenceRunning.input,
    referenceProvider,
    new AbortController().signal
  );
  expect(referenceCompleted.id === referenceRunning.record.id, "manual reference generation completes the same record");
  expect(referenceCompleted.status === "succeeded", "manual reference generation can complete asynchronously");
  expect(referenceCompleted.outputs.length === 1 && referenceCompleted.outputs[0]?.asset, "manual reference generation stores output asset");
  expect(referenceProvider.editCalls === 1, "manual reference generation calls edit provider once");

  const cancellable = imageGeneration.createRunningTextToImageGeneration(
    imageProviderInputFixture({ clientRequestId: "manual-smoke-cancel" })
  );
  const cancelled = imageGeneration.cancelGenerationRecord(cancellable.id);
  expect(cancelled?.status === "cancelled", "manual generation cancellation is persisted");

  const stale = imageGeneration.createRunningTextToImageGeneration(imageProviderInputFixture({ clientRequestId: "manual-smoke-stale" }));
  imageGeneration.markInterruptedGenerationRecordsFailed();
  const interrupted = imageGeneration.getGenerationRecord(stale.id);
  expect(interrupted?.status === "failed", "stale running generation is marked failed on API startup");
}

function imageProviderInputFixture(overrides: Partial<ImageProviderInput> = {}): ImageProviderInput {
  return {
    originalPrompt: "Create a fixture image.",
    presetId: "none",
    prompt: "Create a fixture image.",
    size: {
      width: 1024,
      height: 1024
    },
    sizeApiValue: "1024x1024",
    quality: "auto",
    outputFormat: "png",
    count: 1,
    ...overrides
  };
}

function editImageProviderInputFixture(overrides: Partial<EditImageProviderInput> = {}): EditImageProviderInput {
  return {
    ...imageProviderInputFixture(),
    referenceImages: [
      {
        dataUrl: `data:image/png;base64,${tinyPngBase64}`
      }
    ],
    ...overrides
  };
}

function providerResult(size: string): ProviderResult {
  return {
    model: "fake-image-model",
    size,
    images: [
      {
        b64Json: tinyPngBase64
      }
    ]
  };
}

function planFixture(
  id = "plan-smoke",
  jobs: GenerationPlan["jobs"] = [
    {
      id: "character_anchor",
      role: "character_anchor",
      prompt: "Create one reusable character anchor.",
      count: 1,
      references: [],
      status: "queued",
      outputs: [],
      visible: true
    },
    {
      id: "final_scene",
      role: "final_image",
      prompt: "Create one final scene with the generated character.",
      count: 1,
      references: [
        {
          kind: "generated_output",
          usage: "character",
          jobId: "character_anchor"
        }
      ],
      status: "queued",
      outputs: [],
      visible: true
    }
  ],
  edges: GenerationPlan["edges"] = jobs.some((job) => job.id === "final_scene")
    ? [
        {
          fromJobId: "character_anchor",
          toJobId: "final_scene"
        }
      ]
    : []
): GenerationPlan {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    schemaVersion: 1,
    id,
    title: "Agent executor smoke plan",
    status: "awaiting_confirmation",
    defaults: {
      size: {
        width: 1024,
        height: 1024
      },
      quality: "auto",
      outputFormat: "png",
      count: 1
    },
    jobs,
    edges,
    createdBy: "agent",
    createdAt: now,
    updatedAt: now
  };
}

function selectedReferencePlanFixture(assetId: string): GenerationPlan {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    schemaVersion: 1,
    id: "plan-selected-reference-smoke",
    title: "Selected reference smoke plan",
    status: "awaiting_confirmation",
    defaults: {
      size: {
        width: 1024,
        height: 1024
      },
      quality: "auto",
      outputFormat: "png",
      count: 1
    },
    jobs: [
      {
        id: "final_from_selected",
        role: "final_image",
        prompt: "Create one final image from the selected canvas reference.",
        count: 1,
        references: [
          {
            kind: "selected_canvas_image",
            usage: "style",
            assetId
          }
        ],
        status: "queued",
        outputs: [],
        visible: true
      }
    ],
    edges: [],
    createdBy: "agent",
    createdAt: now,
    updatedAt: now
  };
}

function multiSelectedReferencePlanFixture(): GenerationPlan {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    schemaVersion: 1,
    id: "plan-multi-selected-reference-smoke",
    title: "Multiple selected reference smoke plan",
    status: "awaiting_confirmation",
    defaults: {
      size: {
        width: 1024,
        height: 1024
      },
      quality: "auto",
      outputFormat: "png",
      count: 1
    },
    jobs: [
      {
        id: "caption_selected_1",
        role: "final_image",
        prompt: "Edit selected canvas image one directly and add title typography.",
        count: 1,
        references: [
          {
            kind: "selected_canvas_image",
            usage: "scene",
            assetId: "local-only-reference"
          }
        ],
        status: "queued",
        outputs: [],
        visible: true
      },
      {
        id: "caption_selected_2",
        role: "final_image",
        prompt: "Edit selected canvas image two directly and add title typography.",
        count: 1,
        references: [
          {
            kind: "selected_canvas_image",
            usage: "scene",
            assetId: "local-only-reference-2"
          }
        ],
        status: "queued",
        outputs: [],
        visible: true
      }
    ],
    edges: [],
    createdBy: "agent",
    createdAt: now,
    updatedAt: now
  };
}

function arbitraryCountPlanFixture(): GenerationPlan {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    schemaVersion: 1,
    id: "plan-arbitrary-count-smoke",
    title: "Arbitrary count smoke plan",
    status: "awaiting_confirmation",
    defaults: {
      size: {
        width: 1024,
        height: 1024
      },
      quality: "auto",
      outputFormat: "png",
      count: 1
    },
    jobs: [
      {
        id: "travel_vlog_batch",
        role: "final_image",
        prompt: "Create nine realistic travel vlog stills.",
        count: 9,
        references: [],
        status: "queued",
        outputs: [],
        visible: true
      }
    ],
    edges: [],
    createdBy: "agent",
    createdAt: now,
    updatedAt: now
  };
}

function jobFixture(overrides: Partial<GenerationPlan["jobs"][number]> = {}): GenerationPlan["jobs"][number] {
  return {
    id: "final_image",
    role: "final_image",
    prompt: "Create one polished image.",
    count: 1,
    references: [],
    status: "queued",
    outputs: [],
    visible: true,
    ...overrides
  };
}

function clonePlan(plan: GenerationPlan): GenerationPlan {
  return {
    ...plan,
    defaults: {
      ...plan.defaults,
      size: { ...plan.defaults.size }
    },
    jobs: plan.jobs.map((job) => ({
      ...job,
      size: job.size ? { ...job.size } : undefined,
      references: job.references.map((reference) => ({ ...reference })),
      outputs: job.outputs.map((output) => ({
        ...output,
        asset: output.asset ? { ...output.asset, cloud: output.asset.cloud ? { ...output.asset.cloud } : undefined } : undefined
      }))
    })),
    edges: plan.edges.map((edge) => ({ ...edge }))
  };
}

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

await main();
