-- Link with Steam (verified Steam IDs) -- AF website, approved 2026-12-14.
-- Run in the Supabase SQL editor (or apply as a migration) BEFORE deploying the
-- steam-link edge function and BEFORE publishing the site change.
--
-- What it does
--  1. profiles.steam_verified_at: set only by the steam-link function after Steam
--     confirms the player owns the account.
--  2. steam_link_nonces: one-time codes that tie a Steam sign-in to the website
--     user who started it. Nobody but the service key can read or write it.
--  3. A trigger on profiles: website users can no longer write steam_id,
--     steam_verified_at or discord_id themselves.
--       - steam_id / steam_verified_at keep their old value (a user may only
--         clear their own link by setting steam_id to null).
--       - discord_id is always taken from the user's Discord login.
--     The service key and SECURITY DEFINER functions are not affected.
--     Changes are ignored rather than refused, so the current site keeps working
--     (its profile save simply no longer changes the Steam ID).
--
-- Not changed here: af_user_for_steam still accepts links made before this
-- change ("unverified"). Whether they stop earning after a cut-off date is
-- Jonathan's call; see the bottom of this file.

alter table public.profiles add column if not exists steam_verified_at timestamptz;

-- steam_id is filled in once Steam has confirmed the sign-in; the link is only
-- saved when the same website user confirms it from their own signed-in browser.
create table if not exists public.steam_link_nonces (
  nonce      text primary key,
  user_id    uuid not null references auth.users(id) on delete cascade,
  steam_id   text,
  confirm_hash text unique,   -- SHA-256 of the code the site confirms with (made after Steam answers)
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '10 minutes'
);
create index if not exists steam_link_nonces_user_idx on public.steam_link_nonces (user_id);
alter table public.steam_link_nonces enable row level security;
revoke all on public.steam_link_nonces from anon, authenticated;

-- The signed-in user's Discord ID from their Discord login. Website users cannot
-- read auth.identities themselves, so this small helper runs as the owner.
create or replace function public._login_discord_id()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select i.provider_id from auth.identities i
  where i.user_id = auth.uid() and i.provider = 'discord'
  order by i.created_at
  limit 1
$$;
revoke all on function public._login_discord_id() from public;
grant execute on function public._login_discord_id() to anon, authenticated, service_role;

create or replace function public.profiles_guard_ids()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  login_discord text;
begin
  -- Only requests from website users are limited. The service key
  -- (service_role) and SECURITY DEFINER functions (owner postgres) pass.
  if current_user not in ('anon', 'authenticated') then
    return new;
  end if;

  login_discord := public._login_discord_id();

  if tg_op = 'INSERT' then
    new.steam_id := null;
    new.steam_verified_at := null;
    new.discord_id := login_discord;
  else
    if new.steam_id is null then
      -- unlinking your own Steam account is allowed
      new.steam_verified_at := null;
    else
      new.steam_id := old.steam_id;
      new.steam_verified_at := old.steam_verified_at;
    end if;
    new.discord_id := coalesce(login_discord, old.discord_id);
  end if;
  return new;
end
$$;

revoke all on function public.profiles_guard_ids() from public, anon, authenticated;

drop trigger if exists profiles_guard_ids on public.profiles;
create trigger profiles_guard_ids
  before insert or update on public.profiles
  for each row execute function public.profiles_guard_ids();

-- Old one-time codes are removed by the function on every use; this keeps the
-- table small even if nobody finishes a sign-in.
create or replace function public.steam_link_cleanup()
returns void language sql security definer set search_path = public, pg_temp as $$
  delete from public.steam_link_nonces where expires_at < now();
$$;
revoke all on function public.steam_link_cleanup() from public, anon, authenticated;
grant execute on function public.steam_link_cleanup() to service_role;
grant all on public.steam_link_nonces to service_role;

-- Later, only if Jonathan decides unverified links stop earning (not run now):
-- create or replace function public.af_user_for_steam(p_steam_id text) returns uuid
--   language sql stable as $f$
--   select p.id from public.profiles p
--   where p.steam_id = p_steam_id and p.steam_verified_at is not null limit 1 $f$;
