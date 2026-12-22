-- Migration 003 used the wrong null predicate, so existing notes still need copying.
UPDATE notes SET content = body WHERE content IS NULL;

-- Retries from the same form submission represent one enquiry. Preserve its
-- earliest lead and move any notes from legacy duplicate rows before removing them.
UPDATE notes
SET lead_id = (
  SELECT MIN(keep.id)
  FROM leads AS duplicate
  JOIN leads AS keep ON keep.submission_id = duplicate.submission_id
  WHERE duplicate.id = notes.lead_id
)
WHERE lead_id IN (
  SELECT duplicate.id
  FROM leads AS duplicate
  JOIN leads AS keep ON keep.submission_id = duplicate.submission_id
  WHERE duplicate.id > keep.id AND duplicate.submission_id IS NOT NULL
);

DELETE FROM leads
WHERE submission_id IS NOT NULL
  AND id NOT IN (SELECT MIN(id) FROM leads WHERE submission_id IS NOT NULL GROUP BY submission_id);

CREATE UNIQUE INDEX leads_submission_id_unique ON leads (submission_id);
