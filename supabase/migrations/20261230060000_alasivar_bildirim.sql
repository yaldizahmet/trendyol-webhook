-- ALASIVAR siparis bildirimlerinin hafizasi. Baska hicbir tabloya dokunmaz.
create table public.alasivar_bildirim (
  anahtar text primary key,                    -- siparis+paket+durum bilgisinin ozeti (sha256)
  durum   text not null check (durum in ('gonderiliyor', 'gonderildi')),
  zaman   timestamptz not null default now()
);
alter table public.alasivar_bildirim enable row level security;  -- kural yok: disariya kapali
revoke all on public.alasivar_bildirim from public, anon, authenticated;
grant select, insert, update, delete on public.alasivar_bildirim to service_role;

-- 'yeni': gonder | 'gonderildi': daha once gonderildi | 'mesgul': su an gonderiliyor
create function public.alasivar_al(p_anahtar text) returns text
language plpgsql set search_path = '' as $$
declare v text;
begin
  delete from public.alasivar_bildirim where zaman < now() - interval '90 days';
  insert into public.alasivar_bildirim as b (anahtar, durum) values (p_anahtar, 'gonderiliyor')
  on conflict (anahtar) do update set zaman = now()
    where b.durum = 'gonderiliyor' and b.zaman < now() - interval '60 seconds'
  returning 'yeni' into v;
  if v is not null then return v; end if;
  select case durum when 'gonderildi' then 'gonderildi' else 'mesgul' end into v
    from public.alasivar_bildirim where anahtar = p_anahtar;
  return coalesce(v, 'yeni');
end $$;
revoke all on function public.alasivar_al(text) from public, anon, authenticated;
grant execute on function public.alasivar_al(text) to service_role;
