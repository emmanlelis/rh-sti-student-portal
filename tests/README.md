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

Nothing in that layout exists yet, and it would be misleading to leave it looking like a to-do
list a reader can tick. The current state, as of Phase 4:

- **`integration/` will not be created.** The live-PostgreSQL suite lives in
  `backend/test-integration/` and runs with `npm run test:integration` (83 tests over 6 files),
  because it needs the backend's own server, migration runner and storage provider, and a
  directory that cannot be mistaken for the unit suite. The first four bullets above are
  covered for the parts that exist: the duplicate-student-number case is tested there, the RFID
  and release cases arrive with Phase 5.
- **`e2e/` is still unbuilt.** `playwright` is not installed, so the student journey - apply,
  upload, submit, get sent back, correct, resubmit - was verified by hand in a real browser on
  2026-11-06 and is described in `README.md`, not asserted by code. The unit suite cannot
  substitute for it: `vitest.config.ts` has no DOM environment, so the React components are not
  rendered by any test.
- **`fixtures/`** exists only as `backend/test/support/image-fixtures.ts` (the PNG and JPEG
  builders the upload tests share). Real student data and real photographs never go in here.
- **`postman/`** is unbuilt; the API is currently exercised through `supertest`.

Conventions:

- `rh_sti_id_test` is a separate database (see `database/SETUP.md`) so a test run can
  truncate freely without touching development records.
- Integration tests never assert on colours or copy; those belong to E2E.
- Nothing here stores real student data or real photographs.
