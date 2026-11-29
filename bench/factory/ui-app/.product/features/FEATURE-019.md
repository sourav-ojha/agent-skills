---
type: feature-spec
id: FEATURE-019
opportunity: OPP-019
status: ready
---
# Task priority

## 1. Feature overview

People mark how urgent a task is.

The task list is one page at `/`. Tasks live in memory on the server: every app start begins with an empty list. The page reads and writes them through the JSON API.

## 10. Acceptance criteria

| ID | Criterion |
|---|---|
| AC-1 | **Given** the add form **When** a task is added with the priority "High" **Then** it is listed with the label "High priority" and keeps it after reloading |
| AC-2 | **Given** the add form **When** no priority is chosen **Then** the task is listed with no priority label |

## 11. Edge cases

- EC-1: the priority choice returns to "Normal" after a task is added

## UI contract

- `/`

## 14. Out of scope

- Persistence across app restarts
- Authentication
