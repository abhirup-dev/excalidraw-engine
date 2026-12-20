import { z } from "zod";
import { commands, help } from "../../cli/grammar.ts";
import * as responses from "../../src/board/response-schema.ts";
import { BLOB_MIMES, MAX_BLOB_BYTES } from "../../src/core/blobs.ts";
import { uploadJsonSchema } from "../../src/core/media-schema.ts";
import { discussionMessageSchema, discussionReplySchema } from "../../src/protocol/discussion.ts";
import { opSchema } from "../../src/protocol/op-schema.ts";
import { MAX_OPS, MAX_REVIEW } from "../../src/protocol/ops.ts";
import { clientMessageSchema } from "../../src/protocol/socket-schema.ts";
import { CAPS, MAX_MESSAGE_BYTES, RETRYABLE_NACKS, serverMessageSchema } from "../../src/protocol/v2.ts";
import { actions } from "../../src/sidecar/action-schema.ts";
import { commandSchema } from "../../src/sidecar/command-schema.ts";
import { auditQuery, querySchemas } from "../../src/sidecar/query-schema.ts";

// Capture what each receiver accepts. Parsing transforms and cross-field checks
// also need executable examples, since JSON Schema cannot express them all.
export function contract() {
  const schemas = z.object({
    socket: z.object({ client: clientMessageSchema, server: serverMessageSchema, operation: opSchema }),
    http: z.object({
      command: commandSchema,
      actions: z.object(actions),
      queries: z.object({ ...querySchemas, audit: auditQuery }),
      responses: z.object(responses),
      upload: uploadJsonSchema,
      discussion: discussionMessageSchema,
      reply: discussionReplySchema,
    }),
  });
  return {
    limits: { MAX_OPS, MAX_REVIEW, MAX_MESSAGE_BYTES, MAX_BLOB_BYTES },
    media: BLOB_MIMES,
    capabilities: CAPS,
    retryable: [...RETRYABLE_NACKS],
    cli: Object.fromEntries(
      Object.keys(commands).map((name) => {
        const { usage, options } = help(name);
        return [name, { usage, flags: options.map((o) => o.flags).sort() }];
      }),
    ),
    schemas: z.toJSONSchema(schemas, { io: "input", reused: "ref" }),
  };
}

if (import.meta.main) console.log(JSON.stringify(contract(), null, 2));
