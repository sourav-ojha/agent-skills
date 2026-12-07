---
type: feature-spec
id: FEATURE-021
opportunity: OPP-021
status: ready
---
# Task tags

## 1. Feature overview

People group tasks with short tags.

The task list is one page at `/`. Tasks live in memory on the server: every app start begins with an empty list. The page reads and writes them through the JSON API.

## 10. Acceptance criteria

| ID | Criterion |
|---|---|
| AC-1 | **Given** the add form **When** a task is added with the tags "home, urgent" **Then** it is listed with the tags "#home" and "#urgent" and keeps them after reloading |

## 11. Edge cases

- EC-1: a tag typed twice is shown once

## 12. Error and failure scenarios

- ER-1: a tag with a space or a symbol inside it is refused with "Tags use letters, numbers and dashes" and no task is added

## UI contract

- `/`

## 14. Out of scope

- Persistence across app restarts
- Authentication
