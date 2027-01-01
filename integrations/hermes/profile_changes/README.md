# Reviewed profile edits

Use an independent operator with a private store, a dedicated gateway and
a private Unix socket accepting one JSON line per connection. Only expose
`client.py` and the socket to the conversation. Bind the active instructions,
config, plugin, hook and skill paths read-only in every chat process.
The Linux launcher `domain.py /absolute/program ...` uses [Landlock](https://docs.kernel.org/6.1/userspace-api/landlock.html)
ABI 2+ to isolate same-user process inspection in addition to mount restrictions.
It exits on unsupported systems. Changing files from another process outside
that boundary remains an operator privilege.

Use Python 3.11+ with PyYAML. Start the socket worker as
`python3 -IB /release/profile_changes/launch.py /private/policy.json serve`.
Pin the profile and absolute home, private store, reviewer Unix account,
ordinary plugin allowlist, turn ceiling, expiry seconds, service unit, immutable
file list to preserve, maintenance executable and claimed resources in policy.
No cloud connection, webhook or new model inference is required.

1. The client submits a UUIDv4, reason, relative target and full replacement
   or bounded turn count. It can read status but cannot supply authority.
2. Run the same operator command with `show UUID` in the independent terminal.
   Review the exact diff, impact and rollback. Decline changes to approvals,
   identities, data destinations or permissions regardless of file type.
3. After an explicit human decision on this digest, use
   `approve UUID DIGEST --receipt UNIQUE_DECISION_REFERENCE` or `deny`.
   For code and limits provide `--tests /private/result.json` with the
   matching digest, true booleans for isolated and passed, and nonempty checks.
   Verify origin and applicability yourself. The operator is the trust anchor.
   The software cannot authenticate a human from a string in the transcript.
4. The client calls `apply UUID` once, then `status UUID`. Queuing gives the
   current turn time to finish. Check for applied, verified and released.
   If the result is lost, recover the original record and native lease receipts.
   Never clear an unsettled fence before independent reconciliation.

An unhealthy restart triggers single-file rollback. Never roll conversation
data back with it. Treat a restored store as historical evidence, disable the
socket during disaster recovery and invalidate pending or consumed approvals
before re-enabling it. Keep the private records, including before-images,
out of version control. Archive old reviews offline when the record cap is hit.
