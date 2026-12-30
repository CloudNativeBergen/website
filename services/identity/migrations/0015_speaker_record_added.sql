-- #2022: 1 when an organizer added this person to the organization. Separate
-- from `basis`, which a talk or an organizer role takes over.
ALTER TABLE speaker_record ADD COLUMN added INTEGER NOT NULL DEFAULT 0;
