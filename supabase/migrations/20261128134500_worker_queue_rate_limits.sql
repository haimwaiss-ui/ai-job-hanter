-- Extend the existing private per-user API limiter to BullMQ ingress.
-- Quotas remain fixed in SQL and are always keyed by auth.uid().
begin;

alter table private.user_api_rate_limits
  drop constraint if exists user_api_rate_limits_bucket_check;

alter table private.user_api_rate_limits
  add constraint user_api_rate_limits_bucket_check
  check (bucket in (
    'job_scan',
    'gmail_scan',
    'worker_scrape',
    'worker_ai',
    'worker_submission'
  ));

create or replace function public.consume_user_api_rate_limit(p_bucket text)
returns table(allowed boolean, retry_after_seconds integer)
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_user_id uuid := auth.uid();
  v_now timestamptz := clock_timestamp();
  v_window_seconds integer;
  v_limit integer;
  v_window_started_at timestamptz;
  v_request_count integer;
begin
  if v_user_id is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;

  -- All quotas and windows are server-owned constants.
  case p_bucket
    when 'job_scan' then
      v_limit := 3;
      v_window_seconds := 60;
    when 'gmail_scan' then
      v_limit := 2;
      v_window_seconds := 60;
    when 'worker_scrape' then
      v_limit := 2;
      v_window_seconds := 60;
    when 'worker_ai' then
      v_limit := 10;
      v_window_seconds := 60;
    when 'worker_submission' then
      v_limit := 3;
      v_window_seconds := 60;
    else
      raise exception 'Unsupported rate limit bucket' using errcode = '22023';
  end case;

  insert into private.user_api_rate_limits as limits (
    user_id, bucket, window_started_at, request_count, updated_at
  )
  values (v_user_id, p_bucket, v_now, 1, v_now)
  on conflict (user_id, bucket) do update
  set
    window_started_at = case
      when limits.window_started_at + make_interval(secs => v_window_seconds) <= v_now
        then v_now
      else limits.window_started_at
    end,
    request_count = case
      when limits.window_started_at + make_interval(secs => v_window_seconds) <= v_now
        then 1
      else least(limits.request_count + 1, v_limit + 1)
    end,
    updated_at = v_now
  returning request_count, window_started_at
    into v_request_count, v_window_started_at;

  return query
    select
      v_request_count <= v_limit,
      least(
        v_window_seconds,
        greatest(
          1,
          ceil(extract(epoch from (
            v_window_started_at + make_interval(secs => v_window_seconds) - v_now
          )))::integer
        )
      );
end;
$function$;

revoke all on function public.consume_user_api_rate_limit(text)
  from public, anon, authenticated, service_role;
grant execute on function public.consume_user_api_rate_limit(text)
  to authenticated;

comment on function public.consume_user_api_rate_limit(text) is
  'Atomically consumes a fixed server-defined per-user quota for job scan, Gmail scan, or one of the three BullMQ queues. Tenant is derived from auth.uid().';

commit;
