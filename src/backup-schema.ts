import { isAbsolute } from "node:path";
import { z } from "zod";

export const BACKUP_FORMAT = "agent-boards-backup";
/** Version 2 archives contain the canonical store. */
export const BACKUP_VERSION = 2;

export const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, "Expected a 64-character lowercase hex sha256 digest");

function isSafeBackupPath(path: string): boolean {
  if (isAbsolute(path) || path.includes("\0")) return false;
  const parts = path.split(/[\\/]/);
  return !parts.includes("..") && !parts.includes(".");
}

const backupPathSchema = z
  .string()
  .min(1)
  .refine(isSafeBackupPath, {
    error: (iss) => `Unsafe path in backup: ${String(iss.input)}`,
  });

export const manifestFileSchema = z
  .object({
    path: backupPathSchema,
    bytes: z.int().nonnegative(),
    sha256: sha256Hex,
  })
  .readonly();

export const backupManifestSchema = z
  .object({
    format: z.literal(BACKUP_FORMAT),
    version: z.literal(BACKUP_VERSION),
    createdAt: z.string().min(1),
    engine: z
      .object({
        version: z.string(),
        git: z.string(),
      })
      .readonly(),
    boards: z.array(manifestFileSchema).readonly(),
    linksDb: manifestFileSchema.nullable(),
    /** The store files, relative to `store/` in the archive. */
    store: z
      .array(manifestFileSchema)
      .readonly()
      .refine((files) => files.some((file) => file.path === "boards.db"), "Missing backup database"),
  })
  .readonly();

export const restoreMoveSchema = z
  .object({
    path: z.string().min(1),
    saved: z.string().min(1),
    existed: z.boolean(),
  })
  .readonly();

export const restoreJournalSchema = z
  .object({
    archive: z.string().min(1),
    moves: z.array(restoreMoveSchema).readonly(),
  })
  .readonly();

/** Optional metadata keeps older or minimal lock records such as `{ pid }` active. */
// PID and start time establish ownership. Ignore malformed optional fields individually.
export const lockOwnerSchema = z
  .object({
    pid: z.int().positive(),
    port: z.int().nonnegative().optional().catch(undefined),
    version: z.string().optional().catch(undefined),
    git: z.string().optional().catch(undefined),
    startedAt: z.string().optional().catch(undefined),
  })
  .readonly();

export type ManifestFile = z.infer<typeof manifestFileSchema>;
export type Manifest = z.infer<typeof backupManifestSchema>;
export type RestoreMove = z.infer<typeof restoreMoveSchema>;
export type RestoreJournal = z.infer<typeof restoreJournalSchema>;
export type LockOwner = z.infer<typeof lockOwnerSchema>;

export function parseBackupManifest(raw: unknown, file: string): Manifest {
  const result = backupManifestSchema.safeParse(raw);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  if (issue?.path.length === 1 && issue.path[0] === "format") {
    throw new Error(`${file} is not an Agent Boards backup`);
  }
  if (
    issue?.path.length === 1 &&
    issue.path[0] === "version" &&
    typeof raw === "object" &&
    raw !== null &&
    "version" in raw
  ) {
    throw new Error(
      `${file} is backup version ${String(raw.version)}; this engine requires version ${BACKUP_VERSION} with a SQLite store`,
    );
  }
  if (issue?.path[0] === "store") {
    throw new Error(`${file} has an invalid or missing SQLite store: ${issue.message}`);
  }
  throw result.error;
}
