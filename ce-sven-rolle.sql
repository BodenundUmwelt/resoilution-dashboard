-- CE-Kennzeichnung: Rolle fuer einen externen Zugang (Sven) im ReSoilution-Dashboard
-- Einmal im Supabase-SQL-Editor des Projekts njfzhthulwmuhdivqfvw ausfuehren.
--
-- Ablauf:
--   1) In Supabase unter Authentication -> Users den Sven-Account anlegen
--      (Add user, seine E-Mail, "Auto Confirm User" an). KEIN Passwort noetig:
--      Sven setzt es selbst ueber "Passwort vergessen" auf der Login-Seite.
--   2) Unten die E-Mail von Sven eintragen und dieses Skript ausfuehren.
--
-- Wirkung: Sven bekommt in der profiles-Tabelle role = 'extern'.
-- Das Dashboard zeigt einem Konto mit role = 'extern' nur noch die
-- Forschungsdatenbank und die CE-Kennzeichnung, sonst nichts.
-- Alle anderen Konten (role leer) sehen weiterhin das komplette Dashboard.

-- Spalte role in profiles anlegen (falls noch nicht vorhanden)
alter table public.profiles add column if not exists role text;

-- Sven als externen CE-Nutzer eintragen  --  >>> E-MAIL HIER EINTRAGEN <<<
insert into public.profiles (id, name, role)
select u.id, 'Sven', 'extern'
from auth.users u
where u.email = 'SVEN-EMAIL-HIER-EINTRAGEN'
on conflict (id) do update
  set role = 'extern',
      name = coalesce(public.profiles.name, 'Sven');

-- Kontrolle: so sollte Svens Zeile danach aussehen
-- select p.name, p.role, u.email
-- from public.profiles p join auth.users u on u.id = p.id
-- where u.email = 'SVEN-EMAIL-HIER-EINTRAGEN';
