---
type: feature-spec
id: FEATURE-020
opportunity: OPP-020
status: ready
---
# Search tasks

## 1. Feature overview

People find a task by typing part of its title.

The task list is one page at `/`. Tasks live in memory on the server: every app start begins with an empty list. The page reads and writes them through the JSON API.

## 10. Acceptance criteria

| ID | Criterion |
|---|---|
| AC-1 | **Given** several tasks **When** "milk" is typed in the search box **Then** only tasks whose title contains "milk" (any letter case) are listed |
| AC-2 | **Given** a search that matched nothing **When** the search is cleared **Then** every task is listed again |

## 11. Edge cases

- EC-1: an empty search lists every task

## 12. Error and failure scenarios

- ER-1: a search that matches no task shows "No matching tasks"

## UI contract

- `/`

## 14. Out of scope

- Persistence across app restarts
- Authentication
