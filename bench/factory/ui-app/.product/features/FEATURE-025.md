---
type: feature-spec
id: FEATURE-025
opportunity: OPP-025
status: ready
---
# Reopen a task

## 1. Feature overview

People reopen a task they finished by mistake.

The task list is one page at `/`. Tasks live in memory on the server: every app start begins with an empty list. The page reads and writes them through the JSON API.

## 10. Acceptance criteria

| ID | Criterion |
|---|---|
| AC-1 | **Given** a done task **When** its "Reopen <title>" button is pressed **Then** the task is open again and stays open after reloading |

## 11. Edge cases

- EC-1: an open task has no "Reopen" button

## UI contract

- `/`

## 14. Out of scope

- Persistence across app restarts
- Authentication
