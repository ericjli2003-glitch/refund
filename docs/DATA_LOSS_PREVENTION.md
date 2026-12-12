# Customer data loss prevention

Goal: keep shopper and merchant data from being lost, exported without
authorization or disclosed to the wrong person. Apply this checklist to
stores, assistant connections, support, exports, logs, backups and recovery.
It supplements the [incident response plan](INCIDENT_RESPONSE.md); it is
not evidence that a particular deployment has passed these checks.

## Controls in the code

- The privacy download authenticates the merchant, scopes the request to
  that shop and uses private, no-store headers
  (`app/routes/app.privacy.$requestId.ts`).
- Connection email addresses are sealed with authenticated encryption;
  lookup hashes are separate. This does not encrypt every database column
  or any backup (`app/services/connection-email.server.ts`,
  `app/services/customer-security.server.ts`).
- Access records can identify the shop, actor type, action and record count.
  Logging is best effort, not complete monitoring. Maintenance invokes a
  cleanup routine for expired customer access
  (`app/services/access-log.server.ts`, `app/services/merchant-maintenance.server.ts`).

## Operator checklist

- **Before enabling access:** inventory data flows and approved recipients.
  Restrict production and recovery access to named roles with MFA. Remove
  stale access promptly and review permissions at least every six months.
  Use synthetic data only in QA. Never copy production records into QA.
- **Before release or export:** test tenant isolation with two synthetic
  stores. Check that logs, support files and screenshots exclude personal
  data, secrets and sign-in links. Verify recipient, shop and purpose;
  minimize fields, use an approved encrypted channel, restrict downloads
  and delete working copies after use. Do not export to a public repository.
- **Before enabling backups:** require encryption in transit and at rest for
  every copy, restricted access, separate key protection, documented retention
  and an isolated restore test. Verify each environment independently.
  Test restores at least annually and delete test copies. Record any absence
  of backups explicitly; disk encryption alone is not backup evidence.
- **In operation:** check cleanup jobs, access-log failures, unusual volumes
  and unexpected exports daily. Investigate missing evidence as a gap.
  For suspected disclosure or loss, contain access, preserve restricted
  evidence and follow the incident response plan for escalation, notification
  and recovery. Recheck permissions and retention after recovery.

Keep dated results, owner, environment, exceptions and corrective actions
in restricted records, not this repository. Review after incidents and when
adding any new recipient, integration or storage location.
