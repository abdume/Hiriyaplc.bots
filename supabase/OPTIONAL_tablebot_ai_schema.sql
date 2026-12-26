-- OPTIONAL ADDITIVE AI STORAGE SCHEMA FOR TABLEBOT (APPROVAL REQUIRED)
-- ---------------------------------------------------------------------------
-- 1. Does NOT modify, alter, rename, or delete ANY existing TableBot table.
-- 2. Completely isolated in 3 new tables with strict per-user Row-Level Security (RLS).
-- 3. Only run this in Supabase SQL Editor IF you want AI Chat History, Saved Answers,
--    and Voice/Language preferences synced across Android & Desktop devices.
--    Without running this SQL, TableBot AI still works immediately using isolated
--    per-user browser storage with ZERO database changes.

create table if not exists public.tablebot_ai_conversations (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null default 'Conversation',
  language text not null default 'en' check (language in ('en', 'am')),
  messages jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_tb_ai_conv_user_updated
  on public.tablebot_ai_conversations(user_id, updated_at desc);

alter table public.tablebot_ai_conversations enable row level security;

create policy "tb_ai_conv_select_own" on public.tablebot_ai_conversations
  for select using (auth.uid() = user_id);
create policy "tb_ai_conv_insert_own" on public.tablebot_ai_conversations
  for insert with check (auth.uid() = user_id);
create policy "tb_ai_conv_update_own" on public.tablebot_ai_conversations
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "tb_ai_conv_delete_own" on public.tablebot_ai_conversations
  for delete using (auth.uid() = user_id);

create table if not exists public.tablebot_ai_bookmarks (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  conversation_id text not null default '',
  conversation_title text not null default 'Conversation',
  message_id text not null default '',
  question text not null default '',
  answer text not null default '',
  created_at timestamptz not null default now()
);

create index if not exists idx_tb_ai_bm_user_created
  on public.tablebot_ai_bookmarks(user_id, created_at desc);

alter table public.tablebot_ai_bookmarks enable row level security;

create policy "tb_ai_bm_select_own" on public.tablebot_ai_bookmarks
  for select using (auth.uid() = user_id);
create policy "tb_ai_bm_insert_own" on public.tablebot_ai_bookmarks
  for insert with check (auth.uid() = user_id);
create policy "tb_ai_bm_delete_own" on public.tablebot_ai_bookmarks
  for delete using (auth.uid() = user_id);

create table if not exists public.tablebot_ai_preferences (
  user_id uuid primary key references auth.users(id) on delete cascade,
  language text not null default 'en' check (language in ('en', 'am')),
  voice_input_enabled boolean not null default true,
  voice_output_enabled boolean not null default false,
  voice_lang text not null default 'am' check (voice_lang in ('en', 'am')),
  voice_rate numeric not null default 1.0,
  updated_at timestamptz not null default now()
);

alter table public.tablebot_ai_preferences enable row level security;

create policy "tb_ai_pref_select_own" on public.tablebot_ai_preferences
  for select using (auth.uid() = user_id);
create policy "tb_ai_pref_insert_own" on public.tablebot_ai_preferences
  for insert with check (auth.uid() = user_id);
create policy "tb_ai_pref_update_own" on public.tablebot_ai_preferences
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
