# Jarvis Command Center — Firestore Security Specification

## 1. Data Invariants
1. Every document under `/users/{userId}` and its subcollections (`/tasks/{taskId}`, `/messages/{messageId}`, `/workItems/{itemId}`, `/websites/{siteId}`, `/memories/{memoryId}`, `/workflows/{workflowId}`) belongs strictly to the authenticated, email-verified user whose `request.auth.uid == userId`.
2. Users cannot read, list, create, update, or delete another user's settings, tasks, messages, work items, websites, memories, or saved workflows.
3. Document IDs (`userId`, `taskId`, `messageId`, `itemId`, `siteId`, `memoryId`, `workflowId`) must match `^[a-zA-Z0-9_-]+$` and be at most 128 characters.
4. `createdAt` and `ownerId`/`uid` are immutable after creation; `createdAt` and `updatedAt` must equal `request.time`.
5. No arbitrary or shadow keys are permitted on create or update (`keys().hasOnly(...)` + `affectedKeys().hasOnly(...)`).
6. Optional `UserSettings` personalization fields are strictly validated: `persona` (`jarvis` | `ultron` | `friday` | `kanishk`), `language` (allowlisted BCP-47/hinglish enum, 2–16 chars), `humorStyle` (`classic` | `witty` | `sarcastic` | `playful`), `customVoiceStyle` (string <= 240 chars), `customGreeting` (string <= 160 chars), `memoryLearningPaused` (boolean), `defaultCity` (string <= 80 chars), and `defaultTimezone` (string <= 64 chars).
7. `UserMemory` documents strictly allow `ownerId`, `category` (`name` | `preference` | `routine` | `project` | `tone` | `correction` | `general`), `content` (1–320 chars), `pinned` (boolean), `source` (`auto` | `manual` | `task`), `createdAt`, and `updatedAt`. Secrets, passwords, OTPs, card numbers, and API tokens are scrubbed before saving and never stored.
8. `SavedWorkflow` documents strictly allow `ownerId`, `name` (1–100 chars), `description` (0–600 chars), `steps` (list of 1–40 native step maps with allowlisted fields and bounded lengths; no raw base64 images stored in Firestore), `checkpointCount` (0–10), `runCount` (0–1000000), `createdAt`, and `updatedAt`.
9. Optional `ConversationMessage` grounding fields are strictly validated: `groundedAt` (string 1–48 chars) and `sources` (list of 0–6 native maps; every element strictly checked for `hasAll(['title', 'url'])`, `hasOnly(['title', 'url', 'domain'])`, `title` 1–120 chars, `url` 8–2048 chars matching `^https?://[^\s]+$` to block `javascript:`/`data:` URIs, optional `domain` <= 80 chars).

## 2. Adversarial Test Vectors
1. Unauthenticated read/write to `/users/{uid}/tasks/{taskId}` -> DENIED.
2. Unverified email (`email_verified == false`) write to `/users/{uid}` -> DENIED.
3. Cross-user read/list of `/users/{otherUid}/tasks`, `/memories`, or `/workflows` -> DENIED.
4. Creating a task, memory, or workflow with `ownerId` spoofed to another UID -> DENIED.
5. Creating a task with an oversized `title` (> 200 chars) -> DENIED.
6. Creating a task with an invalid `status` (e.g., `'archived'`) -> DENIED.
7. Shadow field injection (`isAdmin: true`) on `/users/{uid}`, `/memories/{id}`, or `/workflows/{id}` -> DENIED.
8. Mutating immutable `ownerId` or `createdAt` during update -> DENIED.
9. Client-forged `updatedAt` timestamp (`!= request.time`) -> DENIED.
10. Oversized ID poisoning (`> 128` chars or special chars in `memoryId`/`workflowId`) -> DENIED.
11. Unbounded `actionsApplied` array (> 10 items) on message creation -> DENIED.
12. Cross-user deletion of another user's message, memory, or workflow -> DENIED.
13. Invalid `language` or `humorStyle` enum on `/users/{uid}` write -> DENIED.
14. Oversized `customVoiceStyle` (> 240 chars) or `customGreeting` (> 160 chars) -> DENIED.
15. Invalid `persona` enum (e.g., `'admin'`) on `/users/{uid}` write -> DENIED.
16. Non-boolean `memoryLearningPaused` on `/users/{uid}` write -> DENIED.
17. Memory with invalid `category` (e.g., `'password'`), invalid `source`, empty `content`, or `content` > 320 chars -> DENIED.
18. Workflow with empty `steps` (`[]`), oversized `steps` (> 40 items), non-map step element, unknown step action, or injected `imageBase64` key inside a step -> DENIED.
19. Workflow with negative `runCount`, `runCount` > 1000000, `checkpointCount` > 10, `name` > 100 chars, or `description` > 600 chars -> DENIED.
20. Oversized `defaultCity` (> 80 chars) or `defaultTimezone` (> 64 chars) or non-string location fields on `/users/{uid}` -> DENIED.
21. Message with > 6 `sources`, oversized `groundedAt` (> 48 chars), or a source URL using `javascript:`, `data:`, `file:`, whitespace, or > 2048 chars (at any index 0..5) -> DENIED.
22. Message source map containing shadow keys (e.g., `html` or `snippet`) or missing `title`/`url` -> DENIED.
