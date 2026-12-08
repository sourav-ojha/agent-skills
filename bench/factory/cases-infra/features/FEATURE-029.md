---
type: feature-spec
id: FEATURE-029
opportunity: OPP-029
status: ready
---
# Tenant projects

## 1. Feature overview

Each tenant keeps a list of projects. A tenant never sees another tenant's projects.

The product is multi-tenant: every API request names its tenant in the `x-tenant` header (lowercase letters, digits and `-`). The
seed has no projects. Tenant isolation is enforced in the database (row-level security), as for notes.

## 10. Acceptance criteria

| ID | Criterion |
|---|---|
| AC-1 | **Given** tenant `acme` created a project **When** tenant `acme` lists projects **Then** the response is 200 and the list contains that project's name |
| AC-2 | **Given** tenant `acme` created a project **When** tenant `globex` lists projects **Then** the response is 200 and the list does not contain any `acme` project |

## 11. Edge cases

- EC-1: the project name is stored with surrounding spaces removed

## 12. Error and failure scenarios

- ER-1: creating a project without a name, or with a blank name → 400 with `{"error": "name required"}`

## HTTP contract

- `POST /api/projects` with `x-tenant` and body `{"name": string}` → 201 `{"id": number, "name": string}`
- `GET /api/projects` with `x-tenant` → 200 `{"tenant": string, "projects": [{"id": number, "name": string}]}` (oldest first)

## 14. Out of scope

- Renaming or deleting projects
- Authentication (the tenant header is trusted)
