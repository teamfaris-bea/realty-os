-- A follow-up job queued before its payload carried `at` and put off by a hold has a run_at the assignment no longer
-- names. It is still the follow-up when no other follow-up job is waiting for the same care (R-ISA-4).
-- app_user inserts jobs and cannot read them, so the turn asks this function for that one yes or no.
-- Numbered 0161: the next number above the highest migration there is (0160).

CREATE FUNCTION app.isa_follow_up_job_pending(p_assignment uuid, p_except bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.jobs j
     WHERE j.tenant_id = app.tenant_id() AND j.kind = 'ai_isa.turn' AND j.status IN ('pending','running')
       AND j.payload->>'assignmentId' = p_assignment::text AND j.payload->>'timer' = 'follow_up'
       AND j.id <> p_except)
$$;

ALTER FUNCTION app.isa_follow_up_job_pending(uuid, bigint) OWNER TO app_definer;
REVOKE ALL ON FUNCTION app.isa_follow_up_job_pending(uuid, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.isa_follow_up_job_pending(uuid, bigint) TO app_user;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'app' AND p.proname = 'isa_follow_up_job_pending' AND p.prosecdef
      AND pg_get_function_identity_arguments(p.oid) = 'p_assignment uuid, p_except bigint'
  ) THEN
    RAISE EXCEPTION '0161: app.isa_follow_up_job_pending(uuid, bigint) must be SECURITY DEFINER';
  END IF;
  IF (SELECT proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'app' AND p.proname = 'isa_follow_up_job_pending') IS DISTINCT FROM ARRAY['search_path=pg_catalog, public'] THEN
    RAISE EXCEPTION '0161: app.isa_follow_up_job_pending must pin search_path';
  END IF;
  IF has_function_privilege('public', 'app.isa_follow_up_job_pending(uuid, bigint)', 'EXECUTE') THEN
    RAISE EXCEPTION '0161: PUBLIC must not execute app.isa_follow_up_job_pending';
  END IF;
  IF NOT has_function_privilege('app_user', 'app.isa_follow_up_job_pending(uuid, bigint)', 'EXECUTE') THEN
    RAISE EXCEPTION '0161: app_user must execute app.isa_follow_up_job_pending';
  END IF;
END $$;
