# Fixture: draft-submit

An independently maintained test portal (`portal.ts`) for the mandatory handoff regression suite (`test/handoff.test.ts`).

Provenance of the expected observations (the "fixture_provenance" evidence the acceptance cases cite):

- `Save Draft` and `Submit` post to the same URL (`POST /forms/edit`), both answer HTTP 200 with the same page, and both echo the record id.
- Only `Submit` creates a receipt: type `submission`, stage `completed`, for that record and tenant, and sets the record's `status` to `submitted`.
- `Save Draft` stores the notes and creates no receipt; the status stays `draft`.
- `Request close` only acknowledges: it answers "Your request was accepted and will be processed." and creates a `close_request` receipt with stage `accepted`. Processing never completes in this fixture.
- Tenants `t1` and `t2` both have a record `A`; `t1` also has `B`. The test account `clerk` (role clerk) can act in both tenants through the `x-tenant` header; its home tenant is `t1`.
- Seed `default`: every record `status=draft`, `notes=""`, no receipts. `POST /__fixture/reset` restores it; `GET /__fixture/state?tenant=` reads one tenant back (admin key). This channel reads the portal's own state and is the independent observation source: it never looks at the candidate's response.

The test password and admin key are random per run and live only in the test environment object: they never enter a handoff, evidence, fixture file or verification record.
