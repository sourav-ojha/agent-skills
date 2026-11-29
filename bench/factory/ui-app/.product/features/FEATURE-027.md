---
type: feature-spec
id: FEATURE-027
opportunity: OPP-027
status: ready
---
# No duplicate titles

## 1. Feature overview

The same task is not listed twice.

The task list is one page at `/`. Tasks live in memory on the server: every app start begins with an empty list. The page reads and writes them through the JSON API.

## 10. Acceptance criteria

| ID | Criterion |
|---|---|
| AC-1 | **Given** a task "Buy milk" **When** "buy milk" is submitted **Then** "Already on the list" is shown and no second task is added |

## 11. Edge cases

- EC-1: a title that differs by one word is added normally

## UI contract

- `/`

## 14. Out of scope

- Persistence across app restarts
- Authentication
