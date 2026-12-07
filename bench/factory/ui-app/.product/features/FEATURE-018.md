---
type: feature-spec
id: FEATURE-018
opportunity: OPP-018
status: ready
---
# Clear completed tasks

## 1. Feature overview

People remove every finished task in one step.

The task list is one page at `/`. Tasks live in memory on the server: every app start begins with an empty list. The page reads and writes them through the JSON API.

## 10. Acceptance criteria

| ID | Criterion |
|---|---|
| AC-1 | **Given** done and open tasks **When** "Clear completed" is pressed **Then** the done tasks are gone, the open tasks remain, and the same holds after reloading |

## 11. Edge cases

- EC-1: the "Clear completed" button is only shown while at least one task is done

## UI contract

- `/`

## 14. Out of scope

- Persistence across app restarts
- Authentication
