import { z } from "zod";
import { MAX_ID_LENGTH } from "./fields.ts";

export const wireId = z.string().min(1).max(MAX_ID_LENGTH);
export const transactionId = wireId.regex(/\S/, "Expected a nonempty identifier");
export const revision = z.int().nonnegative();
export const epoch = wireId;
