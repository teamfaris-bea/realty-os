-- Lead email: the timeline note (DATA_MODEL R-LEM-13; security notes: docs/ARCHITECTURE.md §21.92).
--
-- When a lead email becomes an inquiry on a person, the intake leaves one note on that person so the words of the
-- email are on their timeline. This migration only makes room for that note:
--
--   notes.source                adds 'lead_email'
--   the author rule             a lead_email note has NO author (the system wrote it down; no member did). Every other
--                               note keeps the rule of 0001: an author, unless imported
--   notes_lead_email_shape      a lead_email note is on a person and has no author
--   notes_lead_email_system     only the system actor of the team inserts one (RESTRICTIVE, on top of notes_insert): no
--                               member, an Owner included, can write a note that reads as the system's
--   app.notes_edit_guard()      a lead_email note is read-only, as an imported note and a call summary are: nobody
--                               changes its words. Pinning is not an edit. Verbatim from 0027 plus that one source
--
-- The note is the lead's own words relayed by a system. It is not a member's note and not a logged activity, so nothing
-- that counts a human update, a human touch or an agent's note counts it (the API reads; R-LEM-13 lists them).
-- No table, no column, no definer and no grant is added or changed. Nothing here sends anything.

-- -----------------------------------------------------------------------------
-- 1. The source
-- -----------------------------------------------------------------------------
ALTER TABLE notes DROP CONSTRAINT notes_source_check;
ALTER TABLE notes ADD CONSTRAINT notes_source_check
  CHECK (source IN ('manual','call_summary','import','logged_activity','lead_email'));

-- -----------------------------------------------------------------------------
-- 2. The author rule. 0001 wrote it without a name (CHECK (imported OR author_user_id IS NOT NULL)); it is found by
--    its exact definition, replaced by a named one, and the migration stops if it is not there.
-- -----------------------------------------------------------------------------
DO $$
DECLARE c name;
BEGIN
  SELECT con.conname INTO STRICT c
    FROM pg_constraint con
   WHERE con.conrelid = 'public.notes'::regclass
     AND con.contype = 'c'
     AND pg_get_constraintdef(con.oid) = 'CHECK ((imported OR (author_user_id IS NOT NULL)))';
  EXECUTE format('ALTER TABLE notes DROP CONSTRAINT %I', c);
EXCEPTION WHEN no_data_found OR too_many_rows THEN
  RAISE EXCEPTION '0128: the notes author check of 0001 was not found exactly once';
END $$;
ALTER TABLE notes ADD CONSTRAINT notes_author_required
  CHECK (imported OR author_user_id IS NOT NULL OR source = 'lead_email');
ALTER TABLE notes ADD CONSTRAINT notes_lead_email_shape
  CHECK (source <> 'lead_email' OR (author_user_id IS NULL AND contact_id IS NOT NULL));

-- -----------------------------------------------------------------------------
-- 3. Only the system writes one
-- -----------------------------------------------------------------------------
CREATE POLICY notes_lead_email_system ON notes AS RESTRICTIVE FOR INSERT
  WITH CHECK (source <> 'lead_email' OR (SELECT app.actor_kind()) = 'system');

-- -----------------------------------------------------------------------------
-- 4. Read-only (verbatim from 0027 except the source list and the sentence of the first refusal)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.notes_edit_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.body IS DISTINCT FROM OLD.body OR NEW.activity_at IS DISTINCT FROM OLD.activity_at
     OR NEW.activity_direction IS DISTINCT FROM OLD.activity_direction OR NEW.activity_outcome IS DISTINCT FROM OLD.activity_outcome THEN
    IF OLD.source IN ('import','call_summary','lead_email') THEN
      RAISE EXCEPTION 'NOTE_READ_ONLY: imported notes, call summaries and lead email notes are not edited' USING ERRCODE = 'check_violation';
    END IF;
    IF app.actor_kind() <> 'user' OR OLD.author_user_id IS DISTINCT FROM app.user_id() THEN
      RAISE EXCEPTION 'NOTE_AUTHOR_ONLY: only the author edits a note' USING ERRCODE = 'check_violation';
    END IF;
    NEW.edited_at := now();
  END IF;
  IF NEW.source IS DISTINCT FROM OLD.source
     -- module 66 (R-PAR-45): a note follows its person into a merge, moved only by app.contacts_merge_children
     OR (NEW.contact_id IS DISTINCT FROM OLD.contact_id
         AND NOT (current_user = 'app_definer' AND OLD.contact_id IS NOT NULL AND NEW.contact_id IS NOT NULL
                  AND EXISTS (SELECT 1 FROM public.contacts c WHERE c.tenant_id = OLD.tenant_id AND c.id = OLD.contact_id
                                 AND c.merged_into_contact_id = NEW.contact_id)))
     OR NEW.deal_id IS DISTINCT FROM OLD.deal_id OR NEW.author_user_id IS DISTINCT FROM OLD.author_user_id
     OR NEW.activity_kind IS DISTINCT FROM OLD.activity_kind OR NEW.imported IS DISTINCT FROM OLD.imported THEN
    RAISE EXCEPTION 'NOTE_IMMUTABLE: a note keeps its parent, author and kind' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

-- -----------------------------------------------------------------------------
-- 5. Self-check
-- -----------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.notes'::regclass AND polname = 'notes_lead_email_system' AND NOT polpermissive AND polcmd = 'a') THEN
    RAISE EXCEPTION '0128: notes needs the restrictive insert policy for lead_email notes';
  END IF;
  IF (SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.notes'::regclass AND conname IN ('notes_source_check','notes_author_required','notes_lead_email_shape')) <> 3 THEN
    RAISE EXCEPTION '0128: notes needs its source, author and lead_email shape checks';
  END IF;
  IF EXISTS (SELECT 1 FROM notes WHERE source = 'lead_email') THEN
    RAISE EXCEPTION '0128: no lead_email note can exist before this migration';
  END IF;
END $$;
