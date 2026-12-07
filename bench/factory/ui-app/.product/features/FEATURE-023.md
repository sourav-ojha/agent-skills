---
type: feature-spec
id: FEATURE-023
opportunity: OPP-023
status: ready
---
# Sort tasks by title

## 1. Feature overview

People list tasks alphabetically.

The task list is one page at `/`. Tasks live in memory on the server: every app start begins with an empty list. The page reads and writes them through the JSON API.

## 10. Acceptance criteria

| ID | Criterion |
|---|---|
| AC-1 | **Given** tasks added in the order "pear", "Apple", "mango" **When** "Sort A-Z" is pressed **Then** the list reads Apple, mango, pear |
| AC-2 | **Given** the list is sorted **When** the button (now "Sort by added") is pressed **Then** the original adding order returns |

## 11. Edge cases

- EC-1: sorting ignores letter case

## UI contract

- `/`

## 14. Out of scope

- Persistence across app restarts
- Authentication
