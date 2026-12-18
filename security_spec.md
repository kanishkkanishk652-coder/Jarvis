# Jarvis Command Center — Firestore Security Specification

## 1. Data Invariants
1. Every document under `/users/{userId}` and its subcollections (`/tasks/{taskId}`, `/messages/{messageId}`, `/workItems/{itemId}`, `/websites/{siteId}`) belongs strictly to the authenticated, email-verified user whose `request.auth.uid == userId`.
2. Users cannot read, list, create, update, or delete another user's settings, tasks, messages, work items, or websites.
3. Document IDs (`userId`, `taskId`, `messageId`, `itemId`, `siteId`) must match `^[a-zA-Z0-9_-]+$` and be at most 128 characters.
4. `createdAt` and `ownerId`/`uid` are immutable after creation; `createdAt` and `updatedAt` must equal `request.time`.
5. No arbitrary or shadow keys are permitted on create or update (`keys().hasOnly(...)` + `affectedKeys().hasOnly(...)`).
6. Optional `UserSettings` voice personalization fields are strictly validated: `persona` (`jarvis` | `ultron` | `friday` | `kanishk`), `language` (allowlisted BCP-47/hinglish enum, 2–16 chars), `humorStyle` (`classic` | `witty` | `sarcastic` | `playful`), `customVoiceStyle` (string <= 240 chars), `customGreeting` (string <= 160 chars).

## 2. Adversarial Test Vectors ("Dirty Dozen")
1. Unauthenticated read/write to `/users/{uid}/tasks/{taskId}` -> DENIED.
2. Unverified email (`email_verified == false`) write to `/users/{uid}` -> DENIED.
3. Cross-user read/list of `/users/{otherUid}/tasks` -> DENIED.
4. Creating a task with `ownerId` spoofed to another UID -> DENIED.
5. Creating a task with an oversized `title` (> 200 chars) -> DENIED.
6. Creating a task with an invalid `status` (e.g., `'archived'`) -> DENIED.
7. Shadow field injection (`isAdmin: true`) on `/users/{uid}` update -> DENIED.
8. Mutating immutable `ownerId` or `createdAt` during task update -> DENIED.
9. Client-forged `updatedAt` timestamp (`!= request.time`) -> DENIED.
10. Oversized ID poisoning (`> 128` chars or special chars in `taskId`) -> DENIED.
11. Unbounded `actionsApplied` array (> 10 items) on message creation -> DENIED.
12. Cross-user deletion of another user's message -> DENIED.
13. Invalid `language` or `humorStyle` enum on `/users/{uid}` write -> DENIED.
14. Oversized `customVoiceStyle` (> 240 chars) or `customGreeting` (> 160 chars) -> DENIED.
15. Invalid `persona` enum (e.g., `'admin'`) on `/users/{uid}` write -> DENIED.
