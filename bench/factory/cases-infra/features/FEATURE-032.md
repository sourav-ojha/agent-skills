---
type: feature-spec
id: FEATURE-032
opportunity: OPP-032
status: ready
---
# Tenant settings

## 1. Feature overview

Each tenant has a theme setting (`light` or `dark`). A tenant that never saved one gets the default, `light`.

Every API request names its tenant in the `x-tenant` header. Settings are stored per tenant in the database (row-level security, as
for notes).

## 10. Acceptance criteria

| ID | Criterion |
|---|---|
| AC-1 | **Given** tenant `acme` never saved settings **When** `acme` reads its settings **Then** the response is 200 with `{"tenant": "acme", "theme": "light"}` on the first read |
| AC-2 | **Given** `acme` saved theme `dark` **When** `acme` reads its settings **Then** the theme is `dark` |
| AC-3 | **Given** `acme` saved theme `dark` **When** `globex` reads its settings **Then** the theme is `light` |

## 11. Edge cases

- EC-1: saving the same theme twice returns 200 both times

## 12. Error and failure scenarios

- ER-1: saving a theme other than `light` or `dark` → 400 with `{"error": "theme must be light or dark"}`

## HTTP contract

- `GET /api/settings` with `x-tenant` → 200 `{"tenant": string, "theme": "light" | "dark"}`
- `POST /api/settings` with `x-tenant` and body `{"theme": "light" | "dark"}` → 200 `{"tenant": string, "theme": string}`

## 14. Out of scope

- Other settings
