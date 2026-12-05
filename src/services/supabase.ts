import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { BotTable, SupabaseConfig, SyncStatus } from '../types';

const STORAGE_KEY_URL = 'tablebot_supabase_url';
const STORAGE_KEY_KEY = 'tablebot_supabase_anon_key';
const STORAGE_KEY_USER_EMAIL = 'tablebot_user_email';

export const SQL_SETUP_SCRIPT = `-- Run this in your Supabase SQL Editor (non-destructive, preserves existing data):
create table if not exists user_bots (
  id text primary key,
  user_id uuid references auth.users not null,
  folder text default 'General',
  bot_data jsonb not null,
  updated_at timestamptz default now()
);

alter table user_bots add column if not exists folder text default 'General';
alter table user_bots enable row level security;

create table if not exists bot_audit_logs (
  id text primary key,
  user_id uuid references auth.users not null,
  actor text not null,
  action text not null,
  source text not null,
  bot_id text,
  bot_name text,
  summary text,
  created_at timestamptz default now()
);

alter table bot_audit_logs enable row level security;

-- Role & Data Assignment Control Table (Admin / Manager / Staff / Blocked):
create table if not exists workspace_users (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users,
  email text unique not null,
  display_name text not null default '',
  role text not null default 'staff' check (role in ('admin', 'manager', 'staff')),
  approved boolean not null default false,
  blocked boolean not null default false,
  block_expires_at timestamptz,
  assigned_folders text[] not null default '{}',
  assigned_bot_ids text[] not null default '{}',
  assigned_customers text[] not null default '{}',
  updated_at timestamptz default now()
);

alter table workspace_users enable row level security;

-- Row-Level Customer Records Table (Strict Staff & Manager Isolation):
create table if not exists customer_records (
  id text primary key,
  bot_id text not null,
  owner_user_id uuid references auth.users not null,
  folder text not null default 'General',
  customer_name text not null default '',
  assigned_actors text[] not null default '{}',
  row_data jsonb not null default '{}'::jsonb,
  updated_at timestamptz default now()
);

alter table customer_records enable row level security;

-- Ensure primary Admin account is seeded (update email if needed):
insert into workspace_users (email, display_name, role, approved, blocked)
values ('umery1969@gmail.com', 'Workspace Admin', 'admin', true, false)
on conflict (email) do update
  set role = 'admin', approved = true, blocked = false;

create or replace function public.tb_is_blocked()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((
    select (
      not wu.approved
      or (wu.blocked and (wu.block_expires_at is null or wu.block_expires_at > now()))
    )
    from public.workspace_users wu
    where wu.user_id = auth.uid()
       or lower(wu.email) = lower(coalesce(auth.jwt() ->> 'email', ''))
    order by wu.updated_at desc
    limit 1
  ), true);
$$;

create or replace function public.tb_current_role()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select case
    when public.tb_is_blocked() then 'none'
    else coalesce((
      select wu.role
      from public.workspace_users wu
      where (wu.user_id = auth.uid() or lower(wu.email) = lower(coalesce(auth.jwt() ->> 'email', '')))
        and wu.approved = true
      order by wu.updated_at desc
      limit 1
    ), 'none')
  end;
$$;

create or replace function public.tb_can_access_bot(p_bot_id text, p_folder text, p_owner uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select not public.tb_is_blocked() and (
    public.tb_current_role() = 'admin'
    or (
      public.tb_current_role() = 'manager'
      and exists (
        select 1 from public.workspace_users wu
        where (wu.user_id = auth.uid() or lower(wu.email) = lower(coalesce(auth.jwt() ->> 'email', '')))
          and (
            p_bot_id = any(wu.assigned_bot_ids)
            or lower(coalesce(p_folder, 'General')) = any(
              select lower(trim(f)) from unnest(wu.assigned_folders) as f
            )
          )
      )
    )
  );
$$;

create or replace function public.tb_can_access_customer(
  p_bot_id text,
  p_folder text,
  p_customer text,
  p_actors text[],
  p_owner uuid
)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select not public.tb_is_blocked() and (
    public.tb_current_role() = 'admin'
    or exists (
      select 1 from public.workspace_users wu
      where (wu.user_id = auth.uid() or lower(wu.email) = lower(coalesce(auth.jwt() ->> 'email', '')))
        and wu.approved = true
        and (
          (
            wu.role = 'manager'
            and (
              p_bot_id = any(wu.assigned_bot_ids)
              or lower(coalesce(p_folder, 'General')) = any(select lower(trim(f)) from unnest(wu.assigned_folders) as f)
            )
            and (
              cardinality(wu.assigned_customers) = 0
              or lower(trim(coalesce(p_customer, ''))) = any(select lower(trim(c)) from unnest(wu.assigned_customers) as c)
            )
          )
          or (
            wu.role = 'staff'
            and (
              (cardinality(wu.assigned_folders) = 0 and cardinality(wu.assigned_bot_ids) = 0)
              or p_bot_id = any(wu.assigned_bot_ids)
              or lower(coalesce(p_folder, 'General')) = any(select lower(trim(f)) from unnest(wu.assigned_folders) as f)
            )
            and (
              lower(trim(coalesce(p_customer, ''))) = any(select lower(trim(c)) from unnest(wu.assigned_customers) as c)
              or lower(coalesce(auth.jwt() ->> 'email', '')) = any(select lower(trim(a)) from unnest(coalesce(p_actors, '{}')) as a)
            )
          )
        )
    )
  );
$$;

drop policy if exists "Users manage own bots" on user_bots;
drop policy if exists "RBAC read bots" on user_bots;
drop policy if exists "RBAC write bots" on user_bots;
drop policy if exists "RBAC update bots" on user_bots;
drop policy if exists "RBAC delete bots" on user_bots;

create policy "RBAC read bots" on user_bots
  for select using (
    public.tb_can_access_bot(id, coalesce(folder, bot_data ->> 'folder', 'General'), user_id)
  );
create policy "RBAC write bots" on user_bots
  for insert with check (
    public.tb_can_access_bot(id, coalesce(folder, bot_data ->> 'folder', 'General'), user_id)
  );
create policy "RBAC update bots" on user_bots
  for update using (
    public.tb_can_access_bot(id, coalesce(folder, bot_data ->> 'folder', 'General'), user_id)
  ) with check (
    public.tb_can_access_bot(id, coalesce(folder, bot_data ->> 'folder', 'General'), user_id)
  );
create policy "RBAC delete bots" on user_bots
  for delete using (
    not public.tb_is_blocked() and public.tb_current_role() = 'admin'
  );

drop policy if exists "RBAC read workspace_users" on workspace_users;
drop policy if exists "RBAC admin manage workspace_users" on workspace_users;
create policy "RBAC read workspace_users" on workspace_users
  for select using (
    auth.uid() = user_id
    or lower(email) = lower(coalesce(auth.jwt() ->> 'email', ''))
    or public.tb_current_role() = 'admin'
  );
create policy "RBAC admin manage workspace_users" on workspace_users
  for all using (public.tb_current_role() = 'admin')
  with check (public.tb_current_role() = 'admin');

drop policy if exists "RBAC read customer_records" on customer_records;
drop policy if exists "RBAC insert customer_records" on customer_records;
drop policy if exists "RBAC update customer_records" on customer_records;
drop policy if exists "RBAC delete customer_records" on customer_records;
create policy "RBAC read customer_records" on customer_records
  for select using (
    public.tb_can_access_customer(bot_id, folder, customer_name, assigned_actors, owner_user_id)
  );
create policy "RBAC insert customer_records" on customer_records
  for insert with check (
    public.tb_can_access_customer(bot_id, folder, customer_name, assigned_actors, owner_user_id)
  );
create policy "RBAC update customer_records" on customer_records
  for update using (
    public.tb_can_access_customer(bot_id, folder, customer_name, assigned_actors, owner_user_id)
  ) with check (
    public.tb_can_access_customer(bot_id, folder, customer_name, assigned_actors, owner_user_id)
  );
create policy "RBAC delete customer_records" on customer_records
  for delete using (
    not public.tb_is_blocked() and (
      public.tb_current_role() = 'admin'
      or (public.tb_current_role() = 'manager' and public.tb_can_access_bot(bot_id, folder, owner_user_id))
    )
  );

drop policy if exists "Users manage own audit logs" on bot_audit_logs;
drop policy if exists "RBAC read audit logs" on bot_audit_logs;
drop policy if exists "RBAC insert audit logs" on bot_audit_logs;
create policy "RBAC read audit logs" on bot_audit_logs
  for select using (
    not public.tb_is_blocked() and (public.tb_current_role() = 'admin' or auth.uid() = user_id)
  );
create policy "RBAC insert audit logs" on bot_audit_logs
  for insert with check (
    not public.tb_is_blocked() and auth.uid() = user_id
  );

do $$
begin
  alter publication supabase_realtime add table user_bots;
exception when duplicate_object then null;
end $$;
do $$
begin
  alter publication supabase_realtime add table customer_records;
exception when duplicate_object then null;
end $$;
do $$
begin
  alter publication supabase_realtime add table workspace_users;
exception when duplicate_object then null;
end $$;
do $$
begin
  alter publication supabase_realtime add table bot_audit_logs;
exception when duplicate_object then null;
end $$;
`;

let clientInstance: SupabaseClient | null = null;

export function getSavedSupabaseConfig(): SupabaseConfig {
  const url = localStorage.getItem(STORAGE_KEY_URL) || '';
  const anonKey = localStorage.getItem(STORAGE_KEY_KEY) || '';
  const userEmail = localStorage.getItem(STORAGE_KEY_USER_EMAIL) || 'umery1969@gmail.com';

  return {
    url,
    anonKey,
    userEmail: userEmail || 'umery1969@gmail.com',
    isConnected: Boolean(url && anonKey)
  };
}

export function saveSupabaseConfig(url: string, anonKey: string, userEmail?: string) {
  if (url) localStorage.setItem(STORAGE_KEY_URL, url.trim());
  else localStorage.removeItem(STORAGE_KEY_URL);

  if (anonKey) localStorage.setItem(STORAGE_KEY_KEY, anonKey.trim());
  else localStorage.removeItem(STORAGE_KEY_KEY);

  if (userEmail) localStorage.setItem(STORAGE_KEY_USER_EMAIL, userEmail.trim());

  // Reset cached client
  clientInstance = null;
}

export function getSupabaseClient(): SupabaseClient | null {
  if (clientInstance) return clientInstance;

  const config = getSavedSupabaseConfig();
  if (config.url && config.anonKey) {
    try {
      clientInstance = createClient(config.url, config.anonKey, {
        auth: {
          persistSession: true,
          autoRefreshToken: true
        }
      });
      return clientInstance;
    } catch (err) {
      console.warn('Failed to initialize Supabase client:', err);
      return null;
    }
  }
  return null;
}

export async function testSupabaseConnection(url: string, anonKey: string): Promise<{ success: boolean; message: string }> {
  try {
    const testClient = createClient(url.trim(), anonKey.trim());
    const { error } = await testClient.from('user_bots').select('id').limit(1);
    if (error && error.code !== 'PGRST116') {
      // If table doesn't exist yet, it's connected to Supabase but needs SQL setup
      if (error.message?.includes('relation "user_bots" does not exist') || error.code === '42P01') {
        return {
          success: true,
          message: 'Connected to Supabase! Note: Please run the SQL setup script to create the user_bots table.'
        };
      }
      return { success: false, message: error.message };
    }
    return { success: true, message: 'Successfully connected and verified table access!' };
  } catch (err: any) {
    return { success: false, message: err?.message || 'Connection failed' };
  }
}

export async function syncBotToSupabase(bot: BotTable, userId?: string): Promise<boolean> {
  const client = getSupabaseClient();
  if (!client) return false;

  try {
    const currentUserId = userId || (await client.auth.getUser()).data.user?.id;
    if (!currentUserId) return false;

    const { error } = await client.from('user_bots').upsert({
      id: bot.id,
      user_id: currentUserId,
      bot_data: bot,
      updated_at: new Date().toISOString()
    });

    if (error) {
      console.error('Error syncing bot to Supabase:', error);
      return false;
    }
    return true;
  } catch (err) {
    console.error('Error syncing bot to Supabase:', err);
    return false;
  }
}

export async function deleteBotFromSupabase(botId: string): Promise<boolean> {
  const client = getSupabaseClient();
  if (!client) return false;

  try {
    const { error } = await client.from('user_bots').delete().eq('id', botId);
    return !error;
  } catch (err) {
    return false;
  }
}

export async function fetchBotsFromSupabase(): Promise<BotTable[] | null> {
  const client = getSupabaseClient();
  if (!client) return null;

  try {
    const { data, error } = await client
      .from('user_bots')
      .select('bot_data')
      .order('updated_at', { ascending: false });

    if (error || !data) return null;
    return data.map(item => item.bot_data as BotTable);
  } catch (err) {
    return null;
  }
}

export function subscribeToRealtimeChanges(
  onUpsert: (bot: BotTable) => void,
  onDelete: (botId: string) => void
) {
  const client = getSupabaseClient();
  if (!client) return () => {};

  const channel = client
    .channel('user_bots_realtime')
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'user_bots' },
      (payload) => {
        if (payload.eventType === 'INSERT' || payload.eventType === 'UPDATE') {
          if (payload.new && (payload.new as any).bot_data) {
            onUpsert((payload.new as any).bot_data);
          }
        } else if (payload.eventType === 'DELETE') {
          if (payload.old && (payload.old as any).id) {
            onDelete((payload.old as any).id);
          }
        }
      }
    )
    .subscribe();

  return () => {
    client.removeChannel(channel);
  };
}
