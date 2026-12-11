# session/compact

## POST /api/session/{sessionID}/compact

Queue a summary of the session's history. Steers by default: it runs before the next model call, ahead of queued messages.

Body:
- `id?: string`
- `delivery?: "steer" | "queue"` steer delivers before the agent's next model call, even mid-work. queue waits until the agent finishes its current work, then delivers one queued item at a time. Sending defaults to steer.
- `experimental?: { switchModel?: Model.Ref_1 }`

Returns: `{ data: Session.Inbox.Compaction }`

## Types

- `Model.Ref_1`: `{ id: string; providerID: string; variant?: string }` Experimental: summarize with the current session model into portable text, then select this model atomically with successful compaction. Failure leaves the current model unchanged.
- `Session.Inbox.Compaction`: `{ id: string; sessionID: string; time: { created }; type: "compaction"; payload: Session.Inbox.CompactionPayload; delivery: "steer" | "queue" }`
- `Session.Inbox.CompactionPayload`: `{ experimental?: { switchModel } }`
