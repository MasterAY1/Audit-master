# Security Specification — KoboClear Recon Firestore Rules

## 1. Data Invariants
1. **Strict Multi-Tenant Isolation**: Every tenant record (`branches`, `receipts`, `statementUploads`, `statementLines`, `reconciliationRuns`, `auditLogs`) lives under `/organizations/{orgId}/...` and requires active membership in `/organizations/{orgId}/members/{request.auth.uid}` (Master Gate), tenant ownership, or verified bootstrapped Super Admin status.
2. **PII Isolation**: `/users/{userId}` contains user email and personal identity metadata and is readable/writable ONLY by `request.auth.uid == userId` (verified email required).
3. **Immutable Audit Trail**: `/organizations/{orgId}/auditLogs/{logId}` is strictly append-only. No user (not even an admin) may update or delete an audit log record.
4. **Terminal State Locking**: Once a `reconciliationRuns` document reaches `status == 'SIGNED_OFF'`, non-admin updates are permanently rejected to lock the audited period.
5. **Anti-Spoofing & Privilege Escalation**: Users cannot assign themselves higher roles in `/organizations/{orgId}/members/{userId}` unless they are the tenant owner or verified Super Admin.
6. **Temporal Integrity**: `createdAt` (on create) and `updatedAt` (on update) must match `request.time`.

## 2. The "Dirty Dozen" Payloads (Expected: PERMISSION_DENIED)
1. **Cross-Tenant Read**: User B attempts to read `/organizations/org_a/receipts/rec_1` without membership in `org_a`.
2. **Shadow Field Injection**: Member creates a receipt with an unapproved ghost field `isBypassed: true`.
3. **Unverified Email Admin Spoof**: Attacker with `email: "dngayomide@gmail.com"` and `email_verified: false` attempts admin access.
4. **Audit Log Tampering**: Auditor attempts `update` or `delete` on `/organizations/org_a/auditLogs/log_1`.
5. **Signed-Off Period Mutation**: Auditor attempts to modify a `reconciliationRuns` document after `status == 'SIGNED_OFF'`.
6. **PII Blanket Read**: Authenticated User B attempts `get` on `/users/user_a`.
7. **ID Poisoning**: Attacker writes a 300-character document ID containing invalid characters (`/`, `$`, spaces).
8. **Resource Exhaustion (Oversized String)**: Attacker submits a 2,000-character `auditNote` exceeding the 500-character limit.
9. **Identity Spoofing on Receipt Create**: Officer A sets `loggedByUserId: "officer_b"` in incoming payload.
10. **Immutable Field Mutation**: Auditor attempts to alter `organizationId` or `createdAt` during a receipt resolution update.
11. **Backdated Timestamp Attack**: Client sends a custom past timestamp instead of `serverTimestamp()` (`request.time`) for `createdAt`.
12. **Self-Privilege Escalation**: Officer attempts to update their own `/organizations/org_a/members/{uid}` document to `role: "BRANCH_MANAGER"`.
