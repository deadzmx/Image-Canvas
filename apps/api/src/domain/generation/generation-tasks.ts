import type { GenerationRecord } from "../contracts.js";
import { createConfiguredImageProvider } from "../providers/image-provider-selection.js";
import type { EditImageProviderInput, ImageProviderInput } from "../../infrastructure/providers/image-provider.js";
import {
  cancelGenerationRecord,
  createRunningReferenceImageGeneration,
  createRunningTextToImageGeneration,
  failGenerationRecord,
  finishReferenceImageGeneration,
  finishTextToImageGeneration,
  getGenerationRecord,
  markInterruptedGenerationRecordsFailed
} from "./image-generation.js";

interface ActiveGenerationTask {
  controller: AbortController;
  completion: Promise<void>;
}

const activeGenerationTasks = new Map<string, ActiveGenerationTask>();
const pendingEditRequests = new Map<string, AbortController>();

export function initializeGenerationTaskManager(): void {
  activeGenerationTasks.clear();
  markInterruptedGenerationRecordsFailed();
}

export async function closeGenerationTaskManager(timeoutMs = 5_000): Promise<void> {
  const tasks = [...activeGenerationTasks.values()];
  tasks.forEach((task) => task.controller.abort("server_shutdown"));
  if (tasks.length === 0) {
    return;
  }

  await Promise.race([
    Promise.allSettled(tasks.map((task) => task.completion)),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))
  ]);
}

export function startTextToImageGenerationTask(input: ImageProviderInput): GenerationRecord {
  const record = createRunningTextToImageGeneration(input);
  if (isTerminalGenerationStatus(record.status) || activeGenerationTasks.has(record.id)) {
    return record;
  }

  startBackgroundGenerationTask(record.id, async (signal) => {
    const provider = await createConfiguredImageProvider(signal);
    await finishTextToImageGeneration(record.id, input, provider, signal);
  });

  return record;
}

export async function startReferenceImageGenerationTask(
  input: EditImageProviderInput,
  signal?: AbortSignal
): Promise<GenerationRecord> {
  const running = await createRunningReferenceImageGeneration(input, signal);
  if (isTerminalGenerationStatus(running.record.status) || activeGenerationTasks.has(running.record.id)) {
    return running.record;
  }

  startBackgroundGenerationTask(running.record.id, async (signal) => {
    const provider = await createConfiguredImageProvider(signal);
    await finishReferenceImageGeneration(running.record.id, running.input, provider, signal);
  });

  return running.record;
}

export function registerPendingEditRequest(clientRequestId: string, controller: AbortController): void {
  pendingEditRequests.set(clientRequestId, controller);
}

export function unregisterPendingEditRequest(clientRequestId: string, controller: AbortController): void {
  if (pendingEditRequests.get(clientRequestId) === controller) {
    pendingEditRequests.delete(clientRequestId);
  }
}

export function readGenerationTaskRecord(generationId: string): GenerationRecord | undefined {
  return getGenerationRecord(generationId);
}

export function cancelGenerationTask(generationId: string): GenerationRecord | undefined {
  pendingEditRequests.get(generationId)?.abort("client_cancelled");
  activeGenerationTasks.get(generationId)?.controller.abort("client_cancelled");
  return cancelGenerationRecord(generationId);
}

function startBackgroundGenerationTask(generationId: string, run: (signal: AbortSignal) => Promise<void>): void {
  const controller = new AbortController();
  let completion: Promise<void>;
  const task: ActiveGenerationTask = {
    controller,
    completion: Promise.resolve()
  };
  activeGenerationTasks.set(generationId, task);

  completion = (async () => {
    try {
      await run(controller.signal);
    } catch (error) {
      try {
        if (controller.signal.aborted) {
          cancelGenerationRecord(generationId);
        } else {
          failGenerationRecord(generationId, errorToMessage(error));
        }
      } catch {
        // The database may already be closed during shutdown; the task is gone either way.
      }
    } finally {
      const activeTask = activeGenerationTasks.get(generationId);
      if (activeTask?.controller === controller) {
        activeGenerationTasks.delete(generationId);
      }
    }
  })();
  task.completion = completion;
}

function isTerminalGenerationStatus(status: GenerationRecord["status"]): boolean {
  return status === "succeeded" || status === "partial" || status === "failed" || status === "cancelled";
}

function errorToMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }

  return "Generation failed. Try again.";
}
