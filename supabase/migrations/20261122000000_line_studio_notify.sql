-- スタジオ予定のグループLINE通知
-- アプリ(公開キー)からは読めないよう、RLS を有効にしてポリシーは作らない(Edge Function の service role だけが使う)

create table if not exists public.line_groups (
  group_id text primary key,
  created_at timestamptz not null default now()
);
alter table public.line_groups enable row level security;

create table if not exists public.line_settings (
  key text primary key,
  value text not null
);
alter table public.line_settings enable row level security;

-- pg_cron から Edge Function を呼ぶときの合言葉
insert into public.line_settings (key, value)
values ('cron_secret', encode(extensions.gen_random_bytes(24), 'hex'))
on conflict (key) do nothing;

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- 毎日 21:00 JST (= 12:00 UTC) に「明日のスタジオ」を通知
select cron.unschedule('line-studio-notify-eve')
where exists (select 1 from cron.job where jobname = 'line-studio-notify-eve');

select cron.schedule(
  'line-studio-notify-eve',
  '0 12 * * *',
  $$
  select net.http_post(
    url := 'https://bcxwfosythkuwdmkwkkj.supabase.co/functions/v1/line-studio-notify',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select value from public.line_settings where key = 'cron_secret')
    ),
    body := '{"days":1}'::jsonb,
    timeout_milliseconds := 20000
  );
  $$
);
