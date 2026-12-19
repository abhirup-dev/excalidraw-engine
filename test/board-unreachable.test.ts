import { expect, test } from "bun:test";
import { decode } from "@toon-format/toon";

test("unreachable engines give scoped recovery on stdout and status 1", async () => {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const local = "http://127.0.0.1:" + listener.port;
  listener.stop();
  for (const target of [local, "http://missing.invalid:3077"]) {
    const json = target === local;
    const proc = Bun.spawn(
      [
        process.execPath,
        "cli/board.ts",
        "describe",
        "--target",
        target,
        "--board",
        "design",
        ...(json ? ["--json"] : []),
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [code, text, err] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect(code).toBe(1);
    expect(err).toBe("");
    const result = json ? JSON.parse(text) : decode(text);
    expect(result).toMatchObject({
      code: "unreachable",
      help: expect.arrayContaining(["board status --target " + target + " --board design"]),
    });
    expect(text).not.toMatch(/ECONN|fetch failed|Unable to connect/i);
    if (json) expect(result.help).toContain("board doctor");
    else {
      expect(result.message).toContain("remote");
      expect(text).not.toContain("board doctor");
    }
  }
}, 15000);
