---
type: feature-spec
id: FEATURE-016
opportunity: OPP-016
status: ready
---
# Rename a task

## 1. Feature overview

People fix a typo in a task title.

The task list is one page at `/`. Tasks live in memory on the server: every app start begins with an empty list. The page reads and writes them through the JSON API.

## 10. Acceptance criteria

| ID | Criterion |
|---|---|
| AC-1 | **Given** a task **When** its "Edit <title>" button is pressed, the title is changed and "Save" is pressed **Then** the list shows the new title and still shows it after reloading |
| AC-2 | **Given** a task being edited **When** "Cancel" is pressed **Then** the original title stays |

## 11. Edge cases

- EC-1: surrounding spaces in the new title are removed before it is saved

## 12. Error and failure scenarios

- ER-1: saving a blank title keeps the old title and shows "Title can't be empty"

## UI contract

- `/`

## 14. Out of scope

- Persistence across app restarts
- Authentication
