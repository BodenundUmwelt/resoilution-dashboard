-- CE-Kennzeichnung: Rolle fuer einen externen Zugang (Sven) im ReSoilution-Dashboard
-- Einmal im Supabase-SQL-Editor des Projekts njfzhthulwmuhdivqfvw ausfuehren.
--
-- Ablauf:
--   1) In Supabase unter Authentication -> Users den Sven-Account anlegen
--      (Add user -> Create new user): E-Mail regulatory@resoilution.com,
--      Passwort festlegen (z.B. Boden-reSoil-2027), "Auto Confirm User" an.
--      Sven kann das Passwort spaeter selbst aendern/zuruecksetzen.
--   2) Dieses Skript ausfuehren (E-Mail unten ist schon eingetragen).
--
-- Wirkung: Sven bekommt in der profiles-Tabelle role = 'extern'.
-- Das Dashboard zeigt einem Konto mit role = 'extern' nur noch die
-- Forschungsdatenbank und die CE-Kennzeichnung, sonst nichts.
-- Alle anderen Konten (role leer) sehen weiterhin das komplette Dashboard.

-- Spalte role in profiles anlegen (falls noch nicht vorhanden)
alter table public.profiles add column if not exists role text;

-- Sven als externen CE-Nutzer eintragen
insert into public.profiles (id, name, role)
select u.id, 'Dr. Sven Breunig', 'extern'
from auth.users u
where u.email = 'regulatory@resoilution.com'
on conflict (id) do update
  set role = 'extern',
      name = coalesce(public.profiles.name, 'Dr. Sven Breunig');

-- Kontrolle: so sollte Svens Zeile danach aussehen
-- select p.name, p.role, u.email
-- from public.profiles p join auth.users u on u.id = p.id
-- where u.email = 'regulatory@resoilution.com';
