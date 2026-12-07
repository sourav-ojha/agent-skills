---
type: feature-spec
id: FEATURE-024
opportunity: OPP-024
status: ready
---
# Progress summary

## 1. Feature overview

People see how much of the list is finished.

The task list is one page at `/`. Tasks live in memory on the server: every app start begins with an empty list. The page reads and writes them through the JSON API.

## 10. Acceptance criteria

| ID | Criterion |
|---|---|
| AC-1 | **Given** 3 tasks of which 1 is done **When** the page is viewed **Then** the progress line reads "1 of 3 done" |
| AC-2 | **Given** the progress line **When** a task is completed or removed **Then** the line updates without reloading |

## 11. Edge cases

- EC-1: with no tasks the progress line reads "0 of 0 done"

## UI contract

- `/`

## 14. Out of scope

- Persistence across app restarts
- Authentication
