-- Run after all migrations in an isolated Supabase test database.
-- Confirms execution-log inserts use the same immediate-revocation guard as
-- worker_operations, rather than trusting only the JWT's worker claim.
do $$
declare
  insert_check text;
begin
  select with_check
    into insert_check
  from pg_policies
  where schemaname = 'public'
    and tablename = 'execution_logs'
    and policyname = 'execution_logs_insert_worker'
    and cmd = 'INSERT';

  if insert_check is null
    or position('auth.uid()' in insert_check) = 0
    or position('private.is_active_worker_session()' in insert_check) = 0 then
    raise exception
      'execution_logs_insert_worker must require auth.uid() and private.is_active_worker_session(); found: %',
      coalesce(insert_check, '<missing>');
  end if;
end;
$$;
