---
type: feature-spec
id: FEATURE-033
opportunity: OPP-001
status: ready
---
<!-- dev-only: Phase 4 cost-set feature (bench/factory/cost-set.json). Never held out, never used by the exit-criteria runner; it has no case patches. -->
# Bulk complete tasks

## 1. Feature overview

People mark several tasks done in one request. Ids that cannot be completed do not stop the others: the response reports what happened to every id.

Tasks live in memory: every app start begins with an empty list. Task ids are strings assigned in creation order ("1", "2", ...).

## 10. Acceptance criteria

| ID | Criterion |
|---|---|
| AC-1 | **Given** several open tasks **When** a bulk complete is sent with their ids **Then** every one of them is done and the response lists their ids under `completed` in request order |
| AC-2 | **Given** some ids that exist and some that do not **When** a bulk complete is sent **Then** the existing tasks are completed anyway and the unknown ids are listed under `not_found` (the request still answers 200) |
| AC-3 | **Given** a task that is already done **When** a bulk complete includes it **Then** it stays done and its id is listed under `already_done`, not under `completed` |
| AC-4 | **Given** a bulk complete **When** the task list is fetched afterwards **Then** it shows `done: true` for exactly the tasks listed under `completed` or `already_done` |

## 11. Edge cases

- EC-1: an id repeated in one request is handled once, at its first position, and appears in only one of the three lists
- EC-2: an empty `ids` array answers 200 with all three lists empty

## 12. Error and failure scenarios

- ER-1: a body without `ids`, or whose `ids` is not an array of strings → 400 with `{"error": "invalid_ids"}`; no task changes
- ER-2: more than 50 ids → 400 with `{"error": "too_many_ids"}`; no task changes

## HTTP contract

- `POST /api/tasks` creates a task: body `{"title": string, "done"?: boolean}` → 201 with the task `{"id": string, "title": string, "done": boolean}`; 400 `{"error": "invalid_title"}` for a missing or blank title
- `GET /api/tasks` → 200 `{"items": [task, ...]}` in creation order
- `POST /api/tasks/bulk-complete` body `{"ids": [string, ...]}` → 200 `{"completed": [string, ...], "already_done": [string, ...], "not_found": [string, ...]}`; 400 `{"error": "invalid_ids"}`; 400 `{"error": "too_many_ids"}`

## 14. Out of scope

- Persistence across restarts
- Authentication
- Undoing a bulk complete
