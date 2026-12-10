---
type: feature-spec
id: FEATURE-034
opportunity: OPP-001
status: ready
---
<!-- dev-only: Phase 4 cost-set feature (bench/factory/cost-set.json). Never held out, never used by the exit-criteria runner; it has no case patches. -->
# Duplicate a task

## 1. Feature overview

People copy a task to reuse its title. The copy is a new, open task; the original is not touched.

Tasks live in memory: every app start begins with an empty list. Task ids are strings assigned in creation order ("1", "2", ...).

## 10. Acceptance criteria

| ID | Criterion |
|---|---|
| AC-1 | **Given** a task **When** it is duplicated **Then** a new task is created with the next id and the title of the original followed by ` (copy)`, and the response is 201 with that task |
| AC-2 | **Given** a task that is done **When** it is duplicated **Then** the copy has `done: false` and the original stays done |
| AC-3 | **Given** a duplicated task **When** the task list is fetched **Then** the copy is last, the original is unchanged and no other task is added |
| AC-4 | **Given** a task **When** it is duplicated twice **Then** two distinct copies exist, both titled with one ` (copy)` suffix |

## 11. Edge cases

- EC-1: duplicating a copy adds another suffix to its title (`Buy milk (copy) (copy)`)
- EC-2: the title is copied exactly: leading and trailing spaces are kept, then ` (copy)` is appended

## 12. Error and failure scenarios

- ER-1: an unknown task id → 404 with `{"error": "not_found"}`; no task is created

## HTTP contract

- `POST /api/tasks` creates a task: body `{"title": string, "done"?: boolean}` → 201 with the task `{"id": string, "title": string, "done": boolean}`; 400 `{"error": "invalid_title"}` for a missing or blank title
- `GET /api/tasks` → 200 `{"items": [task, ...]}` in creation order
- `GET /api/tasks/:id` → 200 with the task; 404 `{"error": "not_found"}`
- `POST /api/tasks/:id/duplicate` (no body) → 201 with the new task `{"id": string, "title": string, "done": false}`; 404 `{"error": "not_found"}`

## 14. Out of scope

- Persistence across restarts
- Authentication
- Copying more than the title
