# Permissions and scopes

Who can read, write, export or administer data in a workspace. The authority is
`src/modules/identity/permissions.ts`, `src/modules/identity/scope.ts` and the catalog in
`src/modules/catalog/catalog.ts`; pages and controls are comfort only. Every page, Route
Handler and Server Action re-checks the session, the role and the record scope on the
server.

## Workspace isolation

- A signed-in session resolves exactly **one active workspace**, from the user's own
  memberships read server-side. A workspace the user is not a member of reads as "not
  found" — its existence is not disclosed.
- Every budget, real-estate, integration, AI-cost, micro-business, bank and alert row
  carries a `workspaceId` (directly or through its parent) and every query filters on
  the active workspace. Exports are scoped the same way; a foreign identifier is never
  looked up.
- Workspaces are separate by design (`PERSONAL`, `FAMILY`, `COMPANY`). Nothing is
  merged or summed across workspaces, and company data is never mixed with personal
  data.
- Provider credentials belong to one workspace and are never returned to the browser
  (only existence/status summaries).
- There is no public sign-up: the seed creates the first account and a valid single-use
  invitation creates others. Invitations are bound to the invited address, expire after
  7 days, are revoked on re-invite, and store only the token's SHA-256 digest.

## Role presets

A membership carries one of four roles. Deny-by-default: a permission absent from the
preset is refused, and an unknown role or permission is refused too.

| Role | `read` | `write` | `export` | `manage-modules` | `manage-members` | `read-internal-rates` |
| --- | --- | --- | --- | --- | --- | --- |
| `OWNER` | yes | yes | yes | yes | yes | yes |
| `ADMIN` | yes | yes | yes | yes | yes | no |
| `MEMBER` | yes | yes | yes | no | no | no |
| `VIEWER` | yes | no | no | no | no | no |

What that means in practice:

- **`read`** is required to open any workspace page or API route (`getSessionUser`).
  A disabled module is refused separately (see [Modules](#modules-and-prerequisites)).
- **`write`** covers ordinary workspace mutations: budget transactions, transfers,
  budgets, goals, recurring series, salary, accounts/categories use (catalogue
  management is manager-only, see below), properties, cashflows, alert rules, AI
  budgets and AI subscriptions, and dismissing alerts. A viewer's forged POST reaches
  no repository call.
- **`export`** is required by every CSV and summary export. `ADMIN`, `MEMBER` and
  `OWNER` have it; `VIEWER` answers `403`.
- **`manage-modules`** covers module toggles and the onboarding wizard. Owner and
  admin only.
- **`manage-members`** covers invitations, role changes, removals and ownership
  transfer. An admin can act only on `MEMBER` and `VIEWER` and can grant only those
  roles; only the owner can grant `ADMIN`, and nobody removes, demotes or grants
  `OWNER` through member management. Ownership moves only through the explicit
  owner-only transfer action.
- **`read-internal-rates`** is granted to the owner only, not to admins. It gates:
  - internal loaded-cost rate cards (`/micro-business/rates`);
  - person-level time reads and engineering labour (`/engineering`);
  - project profitability (`getProjectProfitability` throws `ProfitabilityForbiddenError`
    for every other role, including `ADMIN`).
  The confidential query is not run at all for a role without the permission.
- **Manager-only commercial surfaces** (`canManageBusinessRecords`: `OWNER` and
  `ADMIN`): clients and projects, revenue documents and movements, quotes and seller
  settings, billing rates, recurring business expenses, repository/project mappings,
  imported-invoice matching decisions, AI cost CSV import and allocation policies,
  invoice reconciliation edits and AI provider credentials. Every member reads those
  records; a member or viewer cannot write them.
- **Bank connections**: a personal workspace is owner-only (`isBankOwnerAllowed`). In a
  family or company workspace the bank actions require `write` on the `budget` module.
  Bank sync jobs run with the workspace id and no user session.
- **Server-side only.** Components may hide a control for comfort, but no component
  decides access: the role is read from the session's membership on every request.

## Record scopes (inside a workspace)

Workspace isolation keeps workspaces apart; record scopes decide who inside one
workspace may see and edit a row. They apply to **accounts, transactions, budgets and
goals** (the entity families listed in `RECORD_AUDIT_ENTITY_TYPES`).

| Scope | Read | Write | Meaning in the interface |
| --- | --- | --- | --- |
| `PRIVATE` | creator only | creator only | « Privé » — visible par vous seul |
| `SHARED` | every member | every member | « Partagé » — visible et modifiable par tous les membres |
| `READ_ONLY` | every member | creator only | « Lecture seule » — visible par tous les membres ; vous seul pouvez la modifier |

- New and existing rows default to `PRIVATE`; sharing is deliberate.
- Only the creator may change a row's scope (`canChangeScope`). A forged scope on
  another member's row is ignored by the repository and the audit entry records the
  actual scope.
- An unknown scope fails closed (reads and writes as "not yours").
- A property cashflow linked to a transaction follows that transaction's scope; an
  amount-only cashflow belongs to the property and is visible to the workspace. A
  transaction linked to a property cashflow cannot be deleted (the refusal names the
  property) so a shared calculation can never be broken silently.
- Lists and totals call `visibleTo(viewer)`: they aggregate only the rows the viewer
  may read. A private row never enters another member's monthly totals, exports or
  search results.
- Categories are a workspace-wide vocabulary; renaming, merging, changing the kind or
  deleting one is reserved to owner and admin (`canManageCategories`). Other records
  (properties, loans, clients, projects, invoices, quotes, workflows, alerts) are
  workspace-scoped without a per-row scope.
- Audit entries about scoped entities are shown only when their metadata names a scope
  the viewer may see; other audit families (exports, sessions, modules, invitations)
  are workspace-level.

## Modules and prerequisites

The catalog keys are the only accepted module keys. A module is active when its
`WorkspaceModule` row is enabled **and** all its prerequisites are active; disabling a
prerequisite deactivates dependants without touching their stored rows.

| Module key | Label | Prerequisites | Pages |
| --- | --- | --- | --- |
| `budget` | Budget | — | `/budget` (including `/budget/bank`, `/budget/import`) |
| `real-estate` | Immobilier | — | `/real-estate` (including `/real-estate/calendar`) |
| `development` | Développement | — | `/integrations`, `/engineering` |
| `ai-costs` | Coûts IA | — | `/ai-costs` (overview, explorer, budgets, subscriptions, inbox, import, connections, reconciliation) |
| `agents` | Agents | — | `/agents` |
| `micro-business` | Micro-entreprise | — | `/micro-business` (clients, projects, revenue, rates, expenses, quotes, treasury, mapping, matching, settings) |
| `profitability` | Rentabilité | `budget`, `real-estate` | no page yet (service only; M15-03) |
| `automation` | Automatisation | — | reserved; no page |
| `family` | Famille | — | reserved; no page |

- Disabling a module — or excluding it through the workspace's plan (see
  [Plans and commercial entitlements](#plans-and-commercial-entitlements-m19-07)) — hides
  its navigation and pages (the page renders a `ModuleDisabled` explanation and reads no
  module data), makes its Server Actions refuse with not-found, and makes its exports
  answer `404` JSON before any read.
  Stored rows and configuration stay. The dashboard, alerts and account page are not
  modules; the dashboard shows only active module sections, and alerts of inactive
  modules are hidden and not exported (their stored episodes stay).
- The catalog lists modules with pages; the `/modules` page lets an owner or admin
  enable or disable the entitled ones with their prerequisites. The seed enables
  `budget, real-estate, development` by default (or `SEED_WORKSPACE_MODULES`) and only
  adds missing rows, so a module disabled later stays disabled.
- Onboarding (`/onboarding`) is a guide over existing flows, not a gate: every step is
  resumable, skipping writes no workspace data, and the source-connection step stays
  locked and reads no connection table until the privacy acknowledgement is recorded.

## Plans and commercial entitlements (M19-07)

A commercial plan is a separate, server-side gate on top of technical module activation.
There are no pricing values, billing objects or checkout here: the catalog only
expresses **module sets and a seat limit**.

- `PLAN_CATALOG` (`src/modules/catalog/entitlements.ts`) defines stable, non-priced plans:
  - `default` — « Complet » : all catalog modules, unlimited seats. A workspace with no
    `WorkspaceEntitlement` row uses this plan, so existing workspaces, the seed and the
    demo workspace keep every feature.
  - `restricted` — « Restreint (exemple) » : placeholder plan with modules `budget`,
    `real-estate`, `development`, `micro-business` and `seatLimit: 2`.
- **Effective modules = technical activation AND entitlement.** The resolver applies
  `activeModules()` to the stored `WorkspaceModule` rows with `enabled` reduced by the
  plan allowlist, so prerequisites must be both technically active and entitled. An
  unknown stored plan key fails closed (no module, no new seat). `listMemberships()`
  returns these effective modules; every page, layout, search, alert filter, export
  guard and `requireModule` / `requireApiAccess` check therefore enforces the same
  intersection server-side. Nothing is enforced client-side.
- **A plan change writes only the entitlement row.** `setWorkspacePlan` validates the key,
  upserts `WorkspaceEntitlement` and writes an audited `workspace.plan_change` entry.
  It never touches `WorkspaceModule`, so a plan can disable a feature and a later plan
  change restores the owner's previous activation choices. There is no plan management
  UI or billing integration yet; future billing calls this repository hook.
- **Plan-excluded modules** are hidden from navigation and refused by module guards
  (`404` / `ModuleDisabled`). `/modules` shows them read-only as « Non inclus dans
  l'offre » without a toggle; onboarding shows them read-only and refuses a selection
  containing one; `applyModuleChange` refuses enabling a non-entitled module
  (`not_entitled`).
- **Seat limits** count active members (owner included). Creating an invitation checks
  active members plus live pending invitations (excluding the same address's link being
  replaced) and refuses with `seat_limit`; accepting or registering re-checks active
  members atomically under a workspace row lock and refuses without consuming the
  invitation or creating an account. Pending invitations reserve a seat until accepted,
  revoked or expired. Existing members are grandfathered when a plan shrinks (no
  automatic removal); removing a member or revoking a pending invitation frees
  capacity. An invitation for an existing member consumes no new seat. The members page
  displays the plan and seat usage and hides the invite form when the cap is reached;
  the repository and actions remain authoritative. Seat refusal messages name the plan
  limit, never another workspace's data.
- **Background jobs and provider imports** resolve the same gate through
  `moduleAvailability` / `readWorkspaceModuleAvailability`: `AVAILABLE`,
  `MODULE_DISABLED` or `NOT_ENTITLED` (an unknown plan or a plan-excluded module fails
  closed). Before any provider call, write or audit entry, GitHub/GitLab sync requires
  `development`, bank sync requires `budget`, AI provider and Copilot imports require
  `ai-costs`, and Stripe billing import requires `micro-business`. A skipped run reports
  `SKIPPED` with that reason (jobs and bank sync) or returns `skippedReason` on the
  import result; it contacts no provider and writes no snapshot, ledger row or audit
  event.

## API and export guards

- Every API Route Handler checks the session server-side and answers JSON; the proxy
  only improves navigation and is never the security boundary.
- Exports go through `requireApiAccess("export", module)`:
  - signed out → `401` JSON, before any read;
  - module disabled → `404` JSON;
  - role without `export` (viewer) → `403` with `{"error":"forbidden"}`;
  - allowed → `Cache-Control: no-store`, owner-scoped rows only, bounded read.
- An export writes its audit entry **before** the response; if the entry cannot be
  written the file is withheld (`500`). A refused export (invalid window, unknown
  entity) is not recorded.
- The finAPI server callback (`POST /api/bank/callback`) has no session: it is
  authenticated by the persisted, single-use, short-lived state and the matching
  hosted-form identifier, and always answers `204`. The browser return
  (`GET /api/bank/return`) requires a session, consumes the state atomically and
  redirects only to a fixed path (never a caller-supplied `returnTo`).

## Audit trail

Every security-sensitive or data-changing action writes one `AuditEvent` row through
one server-side helper: workspace, actor (nullable for jobs), stable action code,
coarse entity type and identifier, outcome (`SUCCESS`, `REFUSED`, `FAILED`) and safe
metadata. Covered actions include authentication and refusals, sign-out, session
revocation, password changes, transaction creation/edition/deletion/transfer/
reconciliation/salary booking, salary rates, module toggles, invitations and
membership changes, provider connections and synchronisations, exports and operator
backup/restore.

- Metadata is redacted (`redactAuditMetadata`): sensitive keys are dropped, credential-
  shaped values are dropped even under an innocent key, other free text becomes
  `[redacted]`. No label, amount, token, password, full identifier or raw payload is
  stored.
- The trail is append-only from the application: no update or delete route exists; the
  only deletion path is the 365-day operator cleanup (see
  [Retention and privacy](./retention-and-privacy.md#retention-by-data-class)).
- `/audit` reads one bounded page of the workspace's rows, newest first, filtered by
  record scope where applicable. A member cannot see another member's private-record
  audit entries.

## Sessions and credentials

- Sign-in is credentials + Auth.js JWT, checked against a persisted `Session` row on
  every request. A revoked or missing row refuses the token immediately, even if the
  JWT has not expired. Signing out revokes the current row; a password change revokes
  every active session and changes the password fingerprint.
- `/account` lists the user's sessions (coarse client label `WEB`/`MOBILE`/`UNKNOWN`,
  created, last seen, current marker) and lets them revoke one or all others.
- Passwords are bcrypt hashes; no password, TOTP, recovery code or raw JWT is stored in
  the session row. See [Persisted sessions](../SESSIONS.md).

## Known gap: fine-grained permissions

M18-01 is open. The implementation has the four coarse role presets above plus the
single owner-only `read-internal-rates` permission; there are no custom roles or
per-module/per-scope permission grants beyond the built-in manager, owner and module
checks. See [Limitations](./limitations.md#permissions-and-exports).
