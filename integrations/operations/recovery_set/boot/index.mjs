// Load two identities at most via the installed SDK, never the archived database.
import { readFileSync } from "node:fs";
import { getSessionEntry, upsertSessionEntry } from "/opt/openclaw/dist/plugin-sdk/session-store-runtime.js";

const records = JSON.parse(readFileSync("/index.json", "utf8"));
if (!["seed", "verify"].includes(process.argv[2]) || records.length > 2) process.exit(30);
for (const [i, {sessionId, updatedAt}] of records.entries()) {
  if (!/^[a-f0-9-]{36}$/i.test(sessionId) || !Number.isSafeInteger(updatedAt)) process.exit(31);
  const scope = {agentId: "main", sessionKey: "agent:main:recovery-" + (i+1)};
  if (process.argv[2] === "seed") {
    if (getSessionEntry(scope)) process.exit(32);
    await upsertSessionEntry({...scope, entry: {sessionId, updatedAt}});
  }
  if (getSessionEntry(scope)?.sessionId !== sessionId) process.exit(33);
}
process.exit(0);
