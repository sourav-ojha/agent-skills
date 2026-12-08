---
type: feature-spec
id: FEATURE-030
opportunity: OPP-030
status: ready
---
# Tenant feature flags

## 1. Feature overview

A tenant turns named feature flags on and off. Flags are kept in Redis, per tenant.

Every API request names its tenant in the `x-tenant` header. A flag name is lowercase letters, digits and `-` (1 to 32 characters,
starting with a letter). A flag that was never set is off.

## 10. Acceptance criteria

| ID | Criterion |
|---|---|
| AC-1 | **Given** tenant `acme` turned flag `beta` on **When** tenant `acme` reads flag `beta` **Then** the response is 200 with `enabled` true |
| AC-2 | **Given** tenant `acme` turned flag `beta` on and then off **When** tenant `acme` reads flag `beta` **Then** `enabled` is false |
| AC-3 | **Given** tenant `acme` turned flag `beta` on **When** tenant `globex` reads flag `beta` **Then** `enabled` is false |

## 11. Edge cases

- EC-1: reading a flag that was never set returns 200 with `enabled` false

## 12. Error and failure scenarios

- ER-1: setting a flag with an `enabled` value that is not a boolean → 400 with `{"error": "enabled must be a boolean"}`

## HTTP contract

- `POST /api/flags/{name}` with `x-tenant` and body `{"enabled": boolean}` → 200 `{"name": string, "enabled": boolean}`
- `GET /api/flags/{name}` with `x-tenant` → 200 `{"name": string, "enabled": boolean}`

## 14. Out of scope

- Listing all flags
- Flag expiry
