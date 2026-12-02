-- ====================================================================
-- WG-App Datenbankschema für Supabase
-- Diesen gesamten Code im Supabase SQL Editor ausführen (siehe README.md)
-- ====================================================================

create extension if not exists "pgcrypto";

-- WGs (jede WG hat einen eindeutigen Beitrittscode)
create table if not exists wgs (
  id uuid primary key default gen_random_uuid(),
  code text unique not null,
  name text not null,
  created_at timestamptz default now()
);

-- Mitglieder einer WG
create table if not exists members (
  id uuid primary key default gen_random_uuid(),
  wg_id uuid references wgs(id) on delete cascade not null,
  name text not null,
  quota_percent numeric(5,1) not null default 100, -- Soll-Anteil am WG-Haushalt in % (eine Nachkommastelle, Summe aller Mitglieder sollte zwischen 98 und 100 liegen)
  points int not null default 0,
  created_at timestamptz default now()
);

-- Aufgaben / Aktivitäten
create table if not exists tasks (
  id uuid primary key default gen_random_uuid(),
  wg_id uuid references wgs(id) on delete cascade not null,
  title text not null,
  details text default '',
  points int not null default 10,
  cycle_days int not null default 7, -- Wiederholungszyklus in Tagen
  assigned_member_ids uuid[] default '{}', -- leer = für alle (Pool, nicht Wochenplan)
  phase_week int not null default 0, -- Versatz im Wochenraster, damit die Wochenlast flach bleibt
  last_done_at timestamptz default now(),
  created_at timestamptz default now()
);

-- Historie erledigter Aufgaben (optional, für spätere Auswertungen)
create table if not exists completions (
  id uuid primary key default gen_random_uuid(),
  task_id uuid references tasks(id) on delete cascade not null,
  member_id uuid references members(id) on delete set null,
  points int not null,
  completed_at timestamptz default now()
);

-- Wochenplan: wer in welcher Kalenderwoche (Montag) welche Aufgabe hat
create table if not exists weekly_assignments (
  id uuid primary key default gen_random_uuid(),
  wg_id uuid references wgs(id) on delete cascade not null,
  week_start date not null,
  task_id uuid references tasks(id) on delete cascade not null,
  member_id uuid references members(id) on delete cascade not null,
  points int not null,
  unique (week_start, task_id)
);

create index if not exists weekly_assignments_wg_week_idx
  on weekly_assignments (wg_id, week_start);

-- Row Level Security aktivieren
alter table wgs enable row level security;
alter table members enable row level security;
alter table tasks enable row level security;
alter table completions enable row level security;
alter table weekly_assignments enable row level security;

-- Diese App hat bewusst kein Login ("Vertrauens-App"). Jeder, der
-- den anon-key + die WG-Code kennt, darf lesen/schreiben. Das ist für eine
-- private WG-Tool-Nutzung ausreichend und gewollt.
create policy "public_all_wgs" on wgs for all using (true) with check (true);
create policy "public_all_members" on members for all using (true) with check (true);
create policy "public_all_tasks" on tasks for all using (true) with check (true);
create policy "public_all_completions" on completions for all using (true) with check (true);
create policy "public_all_weekly_assignments" on weekly_assignments for all using (true) with check (true);

-- Realtime aktivieren, damit alle Geräte sofort Änderungen sehen
alter publication supabase_realtime add table members;
alter publication supabase_realtime add table tasks;
alter publication supabase_realtime add table completions;
alter publication supabase_realtime add table weekly_assignments;

-- ====================================================================
-- MIGRATION für bereits bestehende Datenbanken (nur EINMAL ausführen,
-- falls du schema.sql schon vorher komplett ausgeführt hattest):
-- Ändert quota_percent von int auf eine Nachkommastelle, damit z. B.
-- 33.3% bei "Gleichmäßig verteilen" gespeichert werden kann.
-- ====================================================================
-- alter table members alter column quota_percent type numeric(5,1);

-- ====================================================================
-- MIGRATION: Wochenplan (nur EINMAL ausführen, falls tasks schon existierte)
-- ====================================================================
-- alter table tasks add column if not exists phase_week int not null default 0;
--
-- create table if not exists weekly_assignments (
--   id uuid primary key default gen_random_uuid(),
--   wg_id uuid references wgs(id) on delete cascade not null,
--   week_start date not null,
--   task_id uuid references tasks(id) on delete cascade not null,
--   member_id uuid references members(id) on delete cascade not null,
--   points int not null,
--   unique (week_start, task_id)
-- );
-- create index if not exists weekly_assignments_wg_week_idx
--   on weekly_assignments (wg_id, week_start);
-- alter table weekly_assignments enable row level security;
-- create policy "public_all_weekly_assignments" on weekly_assignments for all using (true) with check (true);
-- alter publication supabase_realtime add table weekly_assignments;
-- grant all on table weekly_assignments to anon, authenticated, service_role;
