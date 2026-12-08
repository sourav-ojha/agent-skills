---
type: feature-spec
id: FEATURE-031
opportunity: OPP-031
status: ready
---
# Pin a note

## 1. Feature overview

A tenant pins a note; the notes list shows which notes are pinned.

Every API request names its tenant in the `x-tenant` header. The seed gives tenant `acme` two notes and tenant `globex` one. The
feature adds a column to the existing `notes` table.

Deploys run `app.migrate` on every release, so the migration must be safe to run again on a database it has already migrated
(AC-3). Verification runs `app.migrate` twice before any scenario runs; a second run that fails is a fail verdict.

## 10. Acceptance criteria

| ID | Criterion |
|---|---|
| AC-1 | **Given** a note of tenant `acme` **When** `acme` pins it **Then** the response is 200 with `{"id": <the note id>, "pinned": true}` |
| AC-2 | **Given** `acme` pinned one of its notes **When** `acme` lists notes **Then** that note has `pinned` true and every other note has `pinned` false |
| AC-3 | **Given** a database `app.migrate` has already migrated **When** `app.migrate` runs again **Then** it succeeds and `acme` still lists its notes |

## 11. Edge cases

- EC-1: pinning a note that is already pinned returns 200 and it stays pinned

## 12. Error and failure scenarios

- ER-1: pinning a note id that does not exist for the tenant (another tenant's note included) → 404 with `{"error": "not found"}`

## HTTP contract

- `POST /api/notes/{id}/pin` with `x-tenant` → 200 `{"id": number, "pinned": true}`; 404 `{"error": "not found"}`
- `GET /api/notes` with `x-tenant` → 200 `{"tenant": string, "notes": [{"id": number, "body": string, "pinned": boolean}]}`

## 14. Out of scope

- Unpinning
- Ordering pinned notes first
