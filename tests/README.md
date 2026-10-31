# tests/

Holds the suites that cannot live inside a workspace: cross-module integration tests
and browser E2E. Unit tests stay next to the code they cover (`shared/test/`, and
`backend/src/**/*.test.ts` once services exist), because a test that only needs one
module should be run by that module's author in seconds.

Planned layout, filled in by the phase that needs it:

```
tests/
  integration/    API against a real PostgreSQL on rh_sti_id_test
                  - duplicate student number rejected (section 16)
                  - duplicate active RFID rejected (sections 9, 23.3)
                  - release blocked without printing and an active RFID (23.7-23.8)
                  - replacement keeps old RFID in history (section 11)
  e2e/            Playwright journeys
                  - student applies, uploads photo and signature, tracks status
                  - admin reviews, approves, assigns RFID, releases
  fixtures/        Seed data: students, card UIDs, images
  postman/         Exported collection for the API demo
```

Conventions:

- `rh_sti_id_test` is a separate database (see `database/SETUP.md`) so a test run can
  truncate freely without touching development records.
- Integration tests never assert on colours or copy; those belong to E2E.
- Nothing here stores real student data or real photographs.
