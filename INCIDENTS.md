# Lead Desk incident review

## 1. Late-night leads missing from the morning summary

**How I found it:** I followed the scheduled digest from `POST /api/internal/digest` into `digestWindow` and compared its date bounds with the UTC timestamps stored in `leads.created_at`.

**Cause:** The start of the day was parsed as a machine-local time, while the end included an explicit `+05:30` offset. A cloud runtime may use UTC even when it runs in Mumbai; its local midnight is not IST midnight. The mixed bounds therefore excluded part of the previous IST day, including late evening enquiries.

**Fix:** The digest now derives the previous IST calendar day using UTC arithmetic and queries a half-open interval: IST midnight inclusive through the following IST midnight exclusive. It does not depend on the process timezone or fractional-second precision at the end of the day.

**Regression test:** `daily digest includes late-night IST leads and uses an exclusive next-midnight bound` checks the exact UTC bounds for a 9 AM IST run and verifies a 23:59 IST enquiry is included while the next day's midnight is excluded.

## 2. The “Leads today” counter resets on the live site

**How I found it:** I traced `/api/stats` to the module-local `leadsToday` variable and compared that state with the deployment notes describing multiple Lambda instances that can be frozen or replaced.

**Cause:** Each API process started its counter at zero and incremented only its own memory. Requests routed to a different or newly started instance saw a different value, and every cold start discarded the count.

**Fix:** `/api/stats` now counts rows in the shared database for the current IST day. Each instance calculates the same UTC start and exclusive end bounds from the injected clock, so the result survives restarts and is consistent across instances.

**Regression test:** `today count is read from shared database state after an app instance restarts` creates a lead through one app instance, starts another against the same database, and checks the count.

## 3. The lead list slows down as it grows

**How I found it:** I inspected the list route's query flow. It loaded all leads and then issued separate owner and note-count queries for every row.

**Cause:** The route made up to two extra database round trips per lead. With a hosted database that adds latency to each query, a few hundred rows caused hundreds of serial network calls.

**Fix:** The route now loads leads, owner names, and note counts with one `LEFT JOIN` query and a grouped count.

**Regression test:** `lead list loads owner and note counts with one data query` instruments database preparation and asserts that the request uses only the user lookup and one query for the list, while preserving owner and note-count values.

## 4. Accounts leads visible to the sales manager

**How I found it:** I followed the list route's `leadScope` call. The function's comment said managers were team-scoped, but its branch returned `1 = 1` for both managers and admins.

**Cause:** A manager's team was never included in the SQL predicate, so sales and accounts managers received every team's leads.

**Fix:** Admins retain global access. Managers are now scoped to their own team, and the same scope is applied when opening a lead or adding a note by URL so the list restriction cannot be bypassed.

**Regression test:** `managers only list, open, and add notes to leads in their own team` checks the list and direct endpoints and confirms that a rejected note is not written.

## 5. Existing notes became empty after migration 003

**How I found it:** I read the SQL migration history, especially migration 003, which added `notes.content` and was already applied in production.

**Cause:** Migration 003 copied `body` only where `content IS NOT NULL`. Newly added content values were NULL, so the backfill updated no existing notes. The migration runner correctly skips files recorded as applied, so editing 003 would not repair production and would also break migration history for existing installations.

**Fix:** I left the applied migration unchanged and added migration 004 to copy `body` into `content` where content is NULL. Migration 004 runs on existing deployments because it has a new migration name.

**Regression test:** `new migration backfills notes left empty by already applied migration 003` constructs the applied 001–003 state, inserts a legacy note, runs pending migrations, and verifies its content survives.

## 6. Duplicate enquiries and duplicate thank-you messages

**How I found it:** I traced the public form's `submission_id` through the POST route and migration schema. The form already sent a stable ID for retries, but the API sent email before inserting a lead and the database did not enforce uniqueness.

**Cause:** On slow connections, parallel retries could both send the thank-you email before either wrote a row. Both then inserted separate leads because `submission_id` was not unique.

**Fix:** Migration 004 keeps the earliest row for each existing non-null submission ID, moves any attached notes to that row, and adds a unique index. The API inserts first and sends the thank-you only when that insert succeeds. A repeated ID returns the original lead ID without sending another message. Missing IDs remain supported for older callers.

**Regression test:** `retries with the same submission id create one lead and send one thank-you` submits two simultaneous requests and verifies both responses refer to one lead and the outbox contains one message.

## Verification

Run the project suite with `npm test`. The regression suite covers all six reported problems. The migration is additive because migrations 001–003 have already run in production; deploying the application runs 004 through the existing migration runner.
