create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

-- Private bucket. Only the Edge Function can access the originals.
insert into storage.buckets(id, name, public, file_size_limit, allowed_mime_types)
values ('prism-jpg', 'prism-jpg', false, 32000000, array['image/jpeg']);

create table public.prism_uploads (
  id uuid primary key, tag text not null, bytes integer not null check (bytes between 256 and 32000000),
  created_at timestamptz not null default now(), reads smallint not null default 0, removed boolean not null default false
);
create index prism_age_idx on public.prism_uploads(created_at);
create index prism_quota_idx on public.prism_uploads(tag, created_at);
create table public.prism_job (
  key uuid primary key default gen_random_uuid()
);
insert into public.prism_job default values;
alter table public.prism_uploads enable row level security;
alter table public.prism_job enable row level security;
revoke all on public.prism_uploads, public.prism_job from public, anon, authenticated;
grant select, insert, update on public.prism_uploads to service_role;
grant select on public.prism_job to service_role;

create function public.prism_reserve(p_id uuid, p_tag text, p_size integer)
returns boolean language plpgsql security invoker set search_path = '' as $$
begin
  -- Enforce rolling quotas atomically across concurrent isolates and reject ticket replay.
  perform pg_advisory_xact_lock(1730319);
  if (select count(*) >= 90 or coalesce(sum(bytes),0) + p_size > 120000000
      from public.prism_uploads where tag = p_tag and created_at > now() - interval '1 hour')
     or (select count(*) >= 800 or coalesce(sum(bytes),0) + p_size > 384000000
      from public.prism_uploads where created_at > now() - interval '24 hours')
  then return false; end if;
  insert into public.prism_uploads(id, tag, bytes) values (p_id,p_tag,p_size) on conflict do nothing;
  return found;
end $$;

create function public.prism_read(p_id uuid, p_head boolean)
returns integer language sql security invoker set search_path = '' as $$
  update public.prism_uploads set reads = reads + (case when p_head then 0 else 1 end)
    where id = p_id and not removed and reads < 12 and created_at > now() - interval '1 hour'
    returning bytes;
$$;
revoke all on function public.prism_reserve(uuid,text,integer), public.prism_read(uuid,boolean) from public, anon, authenticated;
grant execute on function public.prism_reserve(uuid,text,integer), public.prism_read(uuid,boolean) to service_role;

-- A randomly generated internal credential never leaves this project. Storage API deletes the bytes.
select cron.schedule('prism-expire','*/5 * * * *', $job$
  delete from public.prism_uploads where removed and created_at < now() - interval '24 hours';
  select net.http_post(
    url := 'https://ecymyxemqbzyyryhtupl.supabase.co/functions/v1/photos/cleanup',
    headers := jsonb_build_object('x-prism-job',key::text, 'Content-Type','application/json'),
    body := '{}'::jsonb, timeout_milliseconds := 30000
  ) from public.prism_job where exists(
    select 1 from public.prism_uploads where not removed and created_at < now() - interval '1 hour'
  );
$job$);
