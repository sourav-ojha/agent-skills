---
type: feature-spec
id: FEATURE-022
opportunity: OPP-022
status: ready
---
# Due dates

## 1. Feature overview

People give a task a day it is due.

The task list is one page at `/`. Tasks live in memory on the server: every app start begins with an empty list. The page reads and writes them through the JSON API.

## 10. Acceptance criteria

| ID | Criterion |
|---|---|
| AC-1 | **Given** the add form **When** a task is added with a due date of 2030-01-15 **Then** it is listed with "Due 2030-01-15" and keeps it after reloading |
| AC-2 | **Given** a task whose due date is in the past and which is open **When** the list is viewed **Then** it is labelled "Overdue" |

## 11. Edge cases

- EC-1: a task with no due date shows no due text
- EC-2: a done task with a past due date is not labelled "Overdue"

## UI contract

- `/`

## 14. Out of scope

- Persistence across app restarts
- Authentication
