---
type: feature-spec
id: FEATURE-028
opportunity: OPP-028
status: ready
---
# Show more

## 1. Feature overview

A long list is shown five tasks at a time.

The task list is one page at `/`. Tasks live in memory on the server: every app start begins with an empty list. The page reads and writes them through the JSON API.

## 10. Acceptance criteria

| ID | Criterion |
|---|---|
| AC-1 | **Given** 12 tasks **When** the page is viewed **Then** 5 are listed with "Showing 5 of 12" and a "Show more" button |
| AC-2 | **Given** 12 tasks **When** "Show more" is pressed twice **Then** all 12 are listed and the button is gone |

## 11. Edge cases

- EC-1: with 5 or fewer tasks there is no "Show more" button

## UI contract

- `/`

## 14. Out of scope

- Persistence across app restarts
- Authentication
