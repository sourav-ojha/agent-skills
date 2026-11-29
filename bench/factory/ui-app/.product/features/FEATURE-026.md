---
type: feature-spec
id: FEATURE-026
opportunity: OPP-026
status: ready
---
# Title length limit

## 1. Feature overview

Task titles stay short enough to read.

The task list is one page at `/`. Tasks live in memory on the server: every app start begins with an empty list. The page reads and writes them through the JSON API.

## 10. Acceptance criteria

| ID | Criterion |
|---|---|
| AC-1 | **Given** the add form **When** a title of 81 characters is submitted **Then** "Title is too long (max 80)" is shown and no task is added |

## 11. Edge cases

- EC-1: a title of exactly 80 characters is added

## 12. Error and failure scenarios

- ER-1: the message disappears when the next valid task is added

## UI contract

- `/`

## 14. Out of scope

- Persistence across app restarts
- Authentication
