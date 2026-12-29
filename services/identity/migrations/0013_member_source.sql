-- #2101 (authz phase 1b): orgs whose roles identity owns. A row stops the
-- Sanity -> identity grant for the org (drift check only) and makes the site
-- read its organizers from identity. Written only by the operator mutation
-- setMemberSource, which refuses unless the latest member sync was clean for
-- the org. Deleting the row is the rollback.
-- IF NOT EXISTS: the preview database already has this table, from the
-- branch's earlier name for this file (0010_member_source.sql).
CREATE TABLE IF NOT EXISTS member_source (
  organizationId TEXT PRIMARY KEY NOT NULL
    REFERENCES organization (id) ON DELETE CASCADE,
  switchedAt INTEGER NOT NULL,
  switchedBy TEXT NOT NULL
);
