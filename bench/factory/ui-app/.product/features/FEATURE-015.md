---
type: feature-spec
id: FEATURE-015
opportunity: OPP-015
status: ready
---
# Complete a task

## 1. Feature overview

People tick a task off when it is done, and untick it by mistake.

The task list is one page at `/`. Tasks live in memory on the server: every app start begins with an empty list. The page reads and writes them through the JSON API.

## 10. Acceptance criteria

| ID | Criterion |
|---|---|
| AC-1 | **Given** an open task **When** its "Complete <title>" checkbox is ticked **Then** the task shows as done (struck through) and still shows after reloading the page |
| AC-2 | **Given** a list with 2 open tasks and 1 done task **When** the page is viewed **Then** the summary line reads "2 open" |

## 11. Edge cases

- EC-1: unticking a done task makes it open again, and the summary line updates at once

## UI contract

- `/`

## 14. Out of scope

- Persistence across app restarts
- Authentication
