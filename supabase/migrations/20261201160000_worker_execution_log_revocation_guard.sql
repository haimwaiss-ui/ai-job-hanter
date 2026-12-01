-- Require a currently active, non-revoked dedicated worker session
-- for execution log inserts. A still-unexpired JWT may retain worker=true
-- after revocation; checking the database session row closes that window.
begin;

drop policy if exists execution_logs_insert_worker on public.execution_logs;

create policy execution_logs_insert_worker
  on public.execution_logs for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and (select private.is_active_worker_session())
  );

comment on policy execution_logs_insert_worker on public.execution_logs is
  'Only the matching tenant may write worker execution logs, and only while the dedicated worker Auth session remains active and provisioned.';

commit;
