import { z } from "zod";
import { MAX_ID_LENGTH } from "./fields.ts";

export const wireId = z.string().min(1).max(MAX_ID_LENGTH);
export const transactionId = wireId.regex(/\S/, "Expected a nonempty identifier");
export const revision = z.int().nonnegative();
export const epoch = wireId;
export const nonnegativeIntegerText = z
  .string()
  .regex(/^\d+$/, "Expected a nonnegative integer")
  .refine((value) => Number.isSafeInteger(Number(value)), "Expected a nonnegative integer")
  .transform(Number);
