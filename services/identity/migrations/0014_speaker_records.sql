-- #2022: a person, and each organization's own record of them. Nothing reads
-- or writes these tables yet.
-- No personal data in erased or removed rows.
-- Never rebuild `user` without saving `speaker_person.user_id`: dropping the
-- table silently sets every link to null.
CREATE TABLE speaker_person (
  speaker_id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT REFERENCES user(id) ON DELETE SET NULL,
  social_tag_opt_out INTEGER NOT NULL DEFAULT 1,
  talk_photos_opt_out INTEGER NOT NULL DEFAULT 1,
  erased_at INTEGER,
  removed_at INTEGER,
  read_at INTEGER NOT NULL
);
CREATE INDEX speaker_person_user_idx ON speaker_person (user_id);

CREATE TABLE speaker_record (
  org_id TEXT NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  speaker_id TEXT NOT NULL REFERENCES speaker_person(speaker_id) ON DELETE CASCADE,
  name TEXT, title TEXT, bio TEXT, photo_url TEXT, slug TEXT, contact_email TEXT,
  links TEXT NOT NULL DEFAULT '[]',
  flags TEXT NOT NULL DEFAULT '[]',
  basis TEXT NOT NULL,
  read_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (org_id, speaker_id)
);
CREATE INDEX speaker_record_speaker_idx ON speaker_record (speaker_id);
CREATE INDEX speaker_record_slug_idx ON speaker_record (org_id, slug);
