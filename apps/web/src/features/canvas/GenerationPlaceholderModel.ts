import type { TLShape } from "tldraw";

export const GENERATION_PLACEHOLDER_TYPE = "generation-placeholder" as const;

export type GenerationPlaceholderStatus = "loading" | "failed";

interface GenerationPlaceholderProps {
  w: number;
  h: number;
  targetWidth: number;
  targetHeight: number;
  status: GenerationPlaceholderStatus;
  error: string;
  requestId: string;
  outputIndex: number;
}

declare module "@tldraw/tlschema" {
  interface TLGlobalShapePropsMap {
    [GENERATION_PLACEHOLDER_TYPE]: GenerationPlaceholderProps;
  }
}

export type GenerationPlaceholderShape = TLShape<typeof GENERATION_PLACEHOLDER_TYPE>;
