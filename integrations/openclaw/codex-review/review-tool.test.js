import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { reviewTool } from "./review-tool.js";

test("only the configured agent can send bounded requests to the review socket", async t => {
  const dir = await mkdtemp(join(tmpdir(), "codex-review-"));
  const socketPath = join(dir, "review.sock");
  const config = { agentId: "reviewer", socketPath };
  assert.equal(reviewTool(config, { agentId: "other" }), null);
  assert.equal(reviewTool(config), null);
  const tool = reviewTool(config, { agentId: "reviewer" });
  await assert.rejects(tool.execute("1", { operation: "start", requestId: "/etc/passwd" }), /request UUID/);
  const requestId = "eed5f911-b845-4f49-aa73-f09ed3d64ff5";
  const server = createServer(connection => {
    connection.once("data", bytes => {
      assert.deepEqual(JSON.parse(bytes), { operation: "status", requestId });
      connection.end('{"ok":true,"data":{"state":"completed","threadId":"native-chat"}}\n');
    });
  });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true });
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  const result = await tool.execute("2", { operation: "status", requestId });
  assert.deepEqual(result.details, { state: "completed", threadId: "native-chat" });
});
