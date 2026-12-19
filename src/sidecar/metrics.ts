import { statSync } from "node:fs";
import { join } from "node:path";

// One set per engine. Never turn board names, users or transaction IDs into labels.
export class Metrics {
  commits = 0;
  rejected = 0;
  duplicate = 0;
  commitMs = 0;
  renderMs = 0;
  renders = 0;
  snapshotBytes = 0;
  deltaBytes = 0;
  full = 0;
  resumed = 0;
  text(sessions: number, dir?: string) {
    const bytes = dir
      ? ["boards.db", "boards.db-wal"].reduce(
          (n, file) => n + (statSync(join(dir, file), { throwIfNoEntry: false })?.size ?? 0),
          0,
        )
      : 0;
    const values: Record<string, number> = {
      'transactions_total{result="committed"}': this.commits,
      'transactions_total{result="rejected"}': this.rejected,
      'transactions_total{result="duplicate"}': this.duplicate,
      commit_seconds_sum: this.commitMs / 1000,
      commit_seconds_count: this.commits,
      render_seconds_sum: this.renderMs / 1000,
      render_seconds_count: this.renders,
      snapshot_bytes_total: this.snapshotBytes,
      delta_bytes_total: this.deltaBytes,
      'subscriptions_total{kind="full"}': this.full,
      'subscriptions_total{kind="delta"}': this.resumed,
      sessions,
      database_bytes: bytes,
    };
    return Object.entries(values)
      .map(([key, value]) => "agent_boards_" + key + " " + value + "\n")
      .join("");
  }
}
