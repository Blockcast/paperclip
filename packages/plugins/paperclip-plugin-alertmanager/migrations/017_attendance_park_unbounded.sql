-- BLO-68340 -- the park term is no longer bounded, so the COMMENT ON TABLE
-- written by 012 is stale, and 012 is checksum-frozen. Comment only: no schema,
-- data or behaviour change. Keep apostrophes out of this header (see 013).

COMMENT ON TABLE plugin_alertmanager_184163d1ba.alert_attendance_observations IS
  'PEN-2918: one row per escalation-ladder attendance determination. '
  'Appended per determination over an already-open alert row -- NOT per alert row created. '
  'Read-only HTTP routes expose it as of 2026-11-07 (PEN-2918 (D)): GET attendance-observations/summary '
  'and GET attendance-observations/undelivered, both board-or-agent and company-scoped. '
  'This SUPERSEDES the header of migration 007, which states that no route or SDK read exists, '
  'and the CAVEAT in migration 008, which states that parkedUntil is not consulted; '
  'both files are checksum-frozen once applied and cannot be edited. '
  'Nothing polls these routes and nothing alerts on them: the record is readable, not binding. '
  'ATTENDANCE TEST, from 2026-11-11 (PEN-6486): an armed monitor, a live blockedBy edge, '
  'or a live deliberate park. Since BLO-68340 a park holds until parkedUntil. Before that it was '
  'BOUNDED to 6 escalation intervals from parkedAt, so older unattended_* rows include parked '
  'rows that had outlasted the bound. '
  'Rows are append-only and never rewritten, so a window reaching before 2026-11-11 also contains '
  'unattended_* rows written by the earlier two-term test, which could not see a park at all; '
  'the earliest attended_park row dates that boundary from the table itself.';
