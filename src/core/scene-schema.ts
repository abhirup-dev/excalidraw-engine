// Standard Zod 4 structural checks for Excalidraw scene envelopes.
// Canonical element validation stays in protocol `elementProblems`; raw saved element checks stay in `src/board/store.ts`.
import { z } from "zod";

export const importSceneEnvelopeSchema = z.looseObject({
  elements: z.array(z.unknown()),
  type: z.literal("excalidraw").optional(),
  files: z.unknown().optional(),
});

export const herdrDrawMetadataSchema = z.looseObject({
  rawElements: z.unknown().optional(),
  blocks: z.unknown().optional(),
  snapshots: z.unknown().optional(),
});

export const savedSceneEnvelopeSchema = z.looseObject({
  type: z.literal("excalidraw"),
  version: z.literal(2),
  elements: z.array(z.unknown()),
  appState: z.unknown().optional(),
  files: z.unknown().optional(),
  herdrDraw: herdrDrawMetadataSchema.optional(),
});
