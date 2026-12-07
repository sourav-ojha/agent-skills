---
type: feature-spec
id: FEATURE-017
opportunity: OPP-017
status: ready
---
# Filter tasks by status

## 1. Feature overview

People narrow the list to open or done tasks.

The task list is one page at `/`. Tasks live in memory on the server: every app start begins with an empty list. The page reads and writes them through the JSON API.

## 10. Acceptance criteria

| ID | Criterion |
|---|---|
| AC-1 | **Given** open and done tasks **When** the "Open" filter is chosen **Then** only open tasks are listed |
| AC-2 | **Given** open and done tasks **When** the "Done" filter is chosen **Then** only done tasks are listed and "All" lists every task |

## 11. Edge cases

- EC-1: a filter with no matching task shows "Nothing here" instead of an empty list

## UI contract

- `/`

## 14. Out of scope

- Persistence across app restarts
- Authentication
