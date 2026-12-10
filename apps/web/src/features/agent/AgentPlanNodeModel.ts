import type { TLShape } from "tldraw";
import type {
  GenerationDependencyEdge,
  GeneratedAsset,
  GenerationJob,
  GenerationJobRole,
  GenerationJobStatus,
  GenerationOutput,
  GenerationPlan,
  GenerationPlanStatus,
  GenerationReference,
  GenerationReferenceUsage,
  OutputStatus
} from "@gpt-image-canvas/shared";

export const AGENT_PLAN_NODE_TYPE = "agent-plan-node" as const;
export const AGENT_PLAN_NODE_ACTION_EVENT = "gpt-image-canvas:agent-plan-node-action" as const;
export const AGENT_PLAN_NODE_WIDTH = 456;
export const AGENT_PLAN_NODE_HEIGHT = 560;

export type AgentPlanNodeActionType = "execute" | "cancel" | "retry_failed";

export interface AgentPlanNodeActionDetail {
  action: AgentPlanNodeActionType;
  planId: string;
  shapeId: string;
  lastRunId?: string;
}

export interface AgentPlanNodeProps {
  plan: unknown;
  w: number;
  h: number;
  selectedJobId: string;
  lastRunId: string;
}

declare module "@tldraw/tlschema" {
  interface TLGlobalShapePropsMap {
    [AGENT_PLAN_NODE_TYPE]: AgentPlanNodeProps;
  }
}

export type AgentPlanNodeShape = TLShape<typeof AGENT_PLAN_NODE_TYPE>;

export interface GenerationPlanOutputSummary {
  finalImageCount: number;
  supportImageCount: number;
  totalImageCount: number;
  jobCount: number;
}

const planStatuses: readonly GenerationPlanStatus[] = [
  "awaiting_confirmation",
  "confirmed",
  "running",
  "succeeded",
  "partial",
  "failed",
  "cancelled"
];
const jobStatuses: readonly GenerationJobStatus[] = ["queued", "running", "succeeded", "failed", "blocked", "cancelled"];
const outputStatuses: readonly OutputStatus[] = ["succeeded", "failed"];
const jobRoles: readonly GenerationJobRole[] = [
  "final_image",
  "variation",
  "character_anchor",
  "style_anchor",
  "reference_anchor"
];
const referenceUsages: readonly GenerationReferenceUsage[] = [
  "subject",
  "character",
  "style",
  "composition",
  "scene",
  "product",
  "other"
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOneOf<T extends string>(value: unknown, values: readonly T[]): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

function isGenerationReference(value: unknown): value is GenerationReference {
  if (!isRecord(value) || !isOneOf(value.usage, referenceUsages)) {
    return false;
  }

  if (value.kind === "selected_canvas_image") {
    return value.assetId === undefined || typeof value.assetId === "string";
  }

  if (value.kind === "generated_output") {
    return typeof value.jobId === "string" && (value.outputId === undefined || typeof value.outputId === "string");
  }

  return false;
}

function isGeneratedAsset(value: unknown): value is GeneratedAsset {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.url === "string" &&
    typeof value.fileName === "string" &&
    typeof value.mimeType === "string" &&
    typeof value.width === "number" &&
    Number.isFinite(value.width) &&
    typeof value.height === "number" &&
    Number.isFinite(value.height) &&
    (value.cloud === undefined || isRecord(value.cloud))
  );
}

function isGenerationOutput(value: unknown): value is GenerationOutput {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    isOneOf(value.status, outputStatuses) &&
    (value.asset === undefined || isGeneratedAsset(value.asset)) &&
    (value.error === undefined || typeof value.error === "string")
  );
}

function isGenerationJob(value: unknown): value is GenerationJob {
  const count = isRecord(value) ? value.count : undefined;

  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    isOneOf(value.role, jobRoles) &&
    typeof value.prompt === "string" &&
    typeof count === "number" &&
    Number.isFinite(count) &&
    count >= 0 &&
    isOneOf(value.status, jobStatuses) &&
    Array.isArray(value.references) &&
    value.references.every(isGenerationReference) &&
    Array.isArray(value.outputs) &&
    value.outputs.every(isGenerationOutput) &&
    typeof value.visible === "boolean" &&
    (value.error === undefined || typeof value.error === "string")
  );
}

function isGenerationDependencyEdge(value: unknown): value is GenerationDependencyEdge {
  return isRecord(value) && typeof value.fromJobId === "string" && typeof value.toJobId === "string";
}

export function isGenerationPlan(value: unknown): value is GenerationPlan {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.title === "string" &&
    isOneOf(value.status, planStatuses) &&
    isRecord(value.defaults) &&
    Array.isArray(value.jobs) &&
    value.jobs.every(isGenerationJob) &&
    Array.isArray(value.edges) &&
    value.edges.every(isGenerationDependencyEdge) &&
    value.createdBy === "agent" &&
    typeof value.createdAt === "string" &&
    typeof value.updatedAt === "string"
  );
}

export function isAgentPlanNodeShape(shape: unknown): shape is AgentPlanNodeShape {
  return isRecord(shape) && shape.type === AGENT_PLAN_NODE_TYPE;
}

export function isUnexecutedPlanStatus(status: GenerationPlanStatus): boolean {
  return status === "awaiting_confirmation";
}

export function isActivePlanStatus(status: GenerationPlanStatus): boolean {
  return status === "confirmed" || status === "running";
}

export function hasFailedPlanJob(plan: GenerationPlan): boolean {
  return plan.jobs.some((job) => {
    if (job.status === "failed" || job.status === "blocked") {
      return true;
    }
    if (job.status !== "succeeded") {
      return false;
    }
    // A partially successful job keeps its good outputs, but still has retryable slots.
    const successfulOutputs = job.outputs.filter((output) => output.status === "succeeded" && output.asset);
    return Boolean(job.error) || successfulOutputs.length < Math.max(0, job.count);
  });
}

export function normalizedJobOutputCount(count: number): number {
  return Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
}

export function summarizeGenerationPlanOutputs(plan: GenerationPlan): GenerationPlanOutputSummary {
  return plan.jobs.reduce<GenerationPlanOutputSummary>(
    (summary, job) => {
      const count = normalizedJobOutputCount(job.count);
      if (job.role === "final_image") {
        summary.finalImageCount += count;
      } else {
        summary.supportImageCount += count;
      }
      summary.totalImageCount += count;
      return summary;
    },
    {
      finalImageCount: 0,
      supportImageCount: 0,
      totalImageCount: 0,
      jobCount: plan.jobs.length
    }
  );
}

export function generationPlanOutputCount(plan: GenerationPlan): number {
  return summarizeGenerationPlanOutputs(plan).totalImageCount;
}

export function createAgentPlanNodeProps(plan: GenerationPlan, lastRunId = ""): AgentPlanNodeProps {
  return {
    plan,
    w: AGENT_PLAN_NODE_WIDTH,
    h: AGENT_PLAN_NODE_HEIGHT,
    selectedJobId: plan.jobs[0]?.id ?? "",
    lastRunId
  };
}

function numberOrDefault(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function stringOrDefault(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export function normalizeAgentPlanForRestore(plan: GenerationPlan): GenerationPlan {
  if (!isActivePlanStatus(plan.status) && !plan.jobs.some((job) => job.status === "running")) {
    return plan;
  }

  return {
    ...plan,
    status: "cancelled",
    updatedAt: new Date().toISOString(),
    jobs: plan.jobs.map((job) =>
      job.status === "running" || (isActivePlanStatus(plan.status) && job.status === "queued")
        ? { ...job, status: "cancelled", error: job.error ?? "Cancelled because the page was refreshed." }
        : job
    )
  };
}

export function normalizeAgentPlanNodePropsForSnapshot(props: unknown): AgentPlanNodeProps {
  if (!isRecord(props)) {
    return {
      plan: null,
      w: AGENT_PLAN_NODE_WIDTH,
      h: AGENT_PLAN_NODE_HEIGHT,
      selectedJobId: "",
      lastRunId: ""
    };
  }

  const rawPlan = props.plan;
  const plan = isGenerationPlan(rawPlan) ? normalizeAgentPlanForRestore(rawPlan) : rawPlan ?? null;

  return {
    plan,
    w: numberOrDefault(props.w, AGENT_PLAN_NODE_WIDTH),
    h: numberOrDefault(props.h, AGENT_PLAN_NODE_HEIGHT),
    selectedJobId: stringOrDefault(props.selectedJobId),
    lastRunId: stringOrDefault(props.lastRunId)
  };
}
