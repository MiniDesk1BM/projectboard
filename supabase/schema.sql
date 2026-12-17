-- ProjectBoard : schéma Supabase (PostgreSQL)
--
-- Installation (une seule fois) :
--   1. Supabase > Authentication > Sign In / Providers : activer « Allow anonymous sign-ins ».
--   2. Supabase > SQL Editor : coller et exécuter ce fichier (il peut être rejoué sans risque).
--
-- Modèle de sécurité :
--   * Les tables ont RLS activé, SANS politique, et aucun droit n'est accordé à anon/authenticated :
--     aucun accès direct (REST) aux tables.
--   * Tout passe par les fonctions ci-dessous (SECURITY DEFINER, search_path vide), accordées au seul rôle
--     « authenticated » (les navigateurs connectés anonymement). Chaque fonction vérifie auth.uid() et l'appartenance au projet.
--   * Les jetons d'invitation ne sont jamais stockés : seul leur hash SHA-256 l'est.
--
-- Modifications simultanées : chaque tâche (et la définition d'un projet) porte un numéro de version et la version
-- de chaque champ (fv). Un client envoie uniquement les champs qu'il a modifiés avec la version dont il est parti :
-- les champs différents sont fusionnés, un même champ modifié entre-temps produit un « conflit » à résoudre côté client.

create sequence if not exists public.rev_seq;

create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  pseudo text not null unique,
  icon text not null,
  created_at timestamptz not null default now(),
  last_seen timestamptz not null default now()
);

create table if not exists public.projects (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles (id) on delete cascade,
  data jsonb not null,
  fv jsonb not null default '{}'::jsonb,
  version int not null default 1,
  rev bigint not null default nextval('public.rev_seq'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles (id) on delete set null
);
create index if not exists projects_owner_idx on public.projects (owner_id);

create table if not exists public.members (
  project_id uuid not null references public.projects (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  role text not null default '',
  joined_at timestamptz not null default now(),
  primary key (project_id, user_id)
);
create index if not exists members_user_idx on public.members (user_id);

create table if not exists public.tasks (
  id uuid primary key,
  project_id uuid not null references public.projects (id) on delete cascade,
  data jsonb not null,
  fv jsonb not null default '{}'::jsonb,
  version int not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles (id) on delete set null
);
create index if not exists tasks_project_idx on public.tasks (project_id);

create table if not exists public.invites (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  token_hash text not null unique,
  role text not null default '',
  created_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_by uuid references public.profiles (id) on delete set null,
  used_at timestamptz,
  revoked_at timestamptz
);
create index if not exists invites_project_idx on public.invites (project_id);

create table if not exists public.messages (
  id bigint generated always as identity primary key,
  project_id uuid not null references public.projects (id) on delete cascade,
  user_id uuid references public.profiles (id) on delete set null,
  body text,
  gif text,
  created_at timestamptz not null default now(),
  check ((body is not null) <> (gif is not null))
);
create index if not exists messages_project_idx on public.messages (project_id, id);

-- Commentaires d'une tâche (ajout seulement, comme la discussion). Supprimés avec la tâche.
create table if not exists public.task_comments (
  id bigint generated always as identity primary key,
  task_id uuid not null references public.tasks (id) on delete cascade,
  project_id uuid not null references public.projects (id) on delete cascade,
  user_id uuid references public.profiles (id) on delete set null,
  body text not null,
  created_at timestamptz not null default now()
);
create index if not exists task_comments_task_idx on public.task_comments (task_id, id);
-- Modification par l'auteur, et commentaire « de blocage » : la tâche pointe vers le commentaire qui explique son blocage
alter table public.task_comments add column if not exists is_block boolean not null default false;
alter table public.task_comments add column if not exists edited_at timestamptz;
alter table public.tasks add column if not exists blocked_comment bigint;

-- Nettoyage : une ancienne version envoyait le contenu des projets à un modèle externe (fonction Edge « ai-assist »).
-- L'assistant est désormais calculé dans le navigateur, sans aucun envoi : ces objets sont supprimés s'ils existent.
drop function if exists public.ai_context(uuid);
drop table if exists public.ai_calls;

alter table public.profiles enable row level security;
alter table public.projects enable row level security;
alter table public.members enable row level security;
alter table public.tasks enable row level security;
alter table public.invites enable row level security;
alter table public.messages enable row level security;
alter table public.task_comments enable row level security;

revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- Validation (liste blanche, côté base)
-- ---------------------------------------------------------------------------------------------

create or replace function public._txt(v jsonb, maxlen int, req boolean default false)
returns text language plpgsql immutable set search_path = '' as $$
declare s text;
begin
  if v is null or jsonb_typeof(v) = 'null' then
    s := '';
  elsif jsonb_typeof(v) <> 'string' then
    raise exception 'Champ invalide' using errcode = 'P0001';
  else
    s := btrim(regexp_replace(v #>> '{}', '[\x01-\x08\x0B\x0C\x0E-\x1F\x7F]', '', 'g'));
  end if;
  if char_length(s) > maxlen then raise exception 'Texte trop long' using errcode = 'P0001'; end if;
  if req and s = '' then raise exception 'Champ obligatoire manquant' using errcode = 'P0001'; end if;
  return s;
end $$;

create or replace function public._date(v jsonb)
returns text language plpgsql immutable set search_path = '' as $$
declare s text; d date;
begin
  if v is null or jsonb_typeof(v) = 'null' then return ''; end if;
  if jsonb_typeof(v) <> 'string' then raise exception 'Date invalide' using errcode = 'P0001'; end if;
  s := v #>> '{}';
  if s = '' then return ''; end if;
  if s !~ '^\d{4}-\d{2}-\d{2}$' then raise exception 'Date invalide' using errcode = 'P0001'; end if;
  begin
    d := s::date;
  exception when others then
    raise exception 'Date invalide' using errcode = 'P0001';
  end;
  if to_char(d, 'YYYY-MM-DD') <> s then raise exception 'Date invalide' using errcode = 'P0001'; end if;
  return s;
end $$;

create or replace function public._oneof(v jsonb, allowed text[], def text)
returns text language plpgsql immutable set search_path = '' as $$
declare s text;
begin
  if v is null or jsonb_typeof(v) = 'null' then return def; end if;
  if jsonb_typeof(v) <> 'string' then raise exception 'Valeur invalide' using errcode = 'P0001'; end if;
  s := v #>> '{}';
  if s = '' then return def; end if;
  if not (s = any (allowed)) then raise exception 'Valeur invalide' using errcode = 'P0001'; end if;
  return s;
end $$;

create or replace function public._check_keys(patch jsonb, allowed text[])
returns void language plpgsql immutable set search_path = '' as $$
declare k text;
begin
  if patch is null or jsonb_typeof(patch) <> 'object' then
    raise exception 'Modification invalide' using errcode = 'P0001';
  end if;
  for k in select jsonb_object_keys(patch) loop
    if not (k = any (allowed)) then raise exception 'Champ inconnu' using errcode = 'P0001'; end if;
  end loop;
end $$;

create or replace function public._norm_project(p jsonb)
returns jsonb language plpgsql immutable set search_path = '' as $$
declare obj jsonb := '[]'::jsonb; o jsonb; s text; st text; en text;
begin
  if p is null or jsonb_typeof(p) <> 'object' then raise exception 'Définition invalide' using errcode = 'P0001'; end if;
  if jsonb_typeof(p -> 'objectives') = 'array' then
    if jsonb_array_length(p -> 'objectives') > 20 then raise exception 'Trop d’objectifs' using errcode = 'P0001'; end if;
    for o in select value from jsonb_array_elements(p -> 'objectives') loop
      s := public._txt(o, 200);
      if s <> '' then obj := obj || to_jsonb(s); end if;
    end loop;
  elsif p -> 'objectives' is not null and jsonb_typeof(p -> 'objectives') <> 'null' then
    raise exception 'Champ invalide' using errcode = 'P0001';
  end if;
  st := public._date(p -> 'start');
  en := public._date(p -> 'end');
  if st <> '' and en <> '' and en < st then
    raise exception 'La date de fin précède la date de début' using errcode = 'P0001';
  end if;
  return jsonb_build_object(
    'name', public._txt(p -> 'name', 80, true),
    'description', public._txt(p -> 'description', 1000),
    'objectives', obj,
    'scope', public._txt(p -> 'scope', 1000),
    'outOfScope', public._txt(p -> 'outOfScope', 1000),
    'criteria', public._txt(p -> 'criteria', 1000),
    'priority', public._oneof(p -> 'priority', array['haute', 'moyenne', 'basse'], 'moyenne'),
    'start', st,
    'end', en);
end $$;

create or replace function public._norm_task(d jsonb, pid uuid)
returns jsonb language plpgsql stable set search_path = '' as $$
declare a text; ids uuid[] := '{}'; st text; du text;
begin
  if d is null or jsonb_typeof(d) <> 'object' then raise exception 'Tâche invalide' using errcode = 'P0001'; end if;
  if jsonb_typeof(d -> 'assignees') = 'array' then
    if jsonb_array_length(d -> 'assignees') > 10 then raise exception 'Trop de personnes affectées' using errcode = 'P0001'; end if;
    for a in select value #>> '{}' from jsonb_array_elements(d -> 'assignees') loop
      if a is null or a !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
        raise exception 'Identifiant invalide' using errcode = 'P0001';
      end if;
      if not exists (select 1 from public.members m where m.project_id = pid and m.user_id = a::uuid) then
        raise exception 'Affectation à un non-membre' using errcode = 'P0001';
      end if;
      if not (a::uuid = any (ids)) then ids := ids || a::uuid; end if;
    end loop;
  elsif d -> 'assignees' is not null and jsonb_typeof(d -> 'assignees') <> 'null' then
    raise exception 'Champ invalide' using errcode = 'P0001';
  end if;
  st := public._date(d -> 'start');
  du := public._date(d -> 'due');
  if st <> '' and du <> '' and du < st then raise exception 'L’échéance précède le début' using errcode = 'P0001'; end if;
  return jsonb_build_object(
    'title', public._txt(d -> 'title', 120, true),
    'desc', public._txt(d -> 'desc', 2000),
    'category', public._oneof(d -> 'category', array['conception', 'developpement', 'tests'], 'conception'),
    'status', public._oneof(d -> 'status', array['todo', 'doing', 'done'], 'todo'),
    'assignees', coalesce((select jsonb_agg(x order by x) from unnest(ids) x), '[]'::jsonb),
    'start', st,
    'due', du);
end $$;

-- Champs réellement modifiés (valeur normalisée différente) ET déjà changés par quelqu'un d'autre depuis la version de base
create or replace function public._conflicts(cur jsonb, cand jsonb, fv jsonb, patch jsonb, base int)
returns text[] language sql immutable set search_path = '' as $$
  select coalesce(array_agg(k order by k), '{}'::text[])
  from jsonb_object_keys(patch) k
  where cand -> k is distinct from cur -> k and coalesce((fv ->> k)::int, 0) > base
$$;

create or replace function public._changed_fv(cur jsonb, cand jsonb, newv int)
returns jsonb language sql immutable set search_path = '' as $$
  select coalesce(jsonb_object_agg(k, newv), '{}'::jsonb)
  from jsonb_object_keys(cand) k
  where cand -> k is distinct from cur -> k
$$;

-- ---------------------------------------------------------------------------------------------
-- Identité
-- ---------------------------------------------------------------------------------------------

create or replace function public._new_pseudo(out p_pseudo text, out p_icon text)
language plpgsql volatile set search_path = '' as $$
declare
  names text[] := array['Lion','Renard','Panda','Loutre','Hibou','Dauphin','Koala','Tigre','Ours','Lapin','Grenouille','Pingouin',
    'Girafe','Zebre','Elephant','Singe','Loup','Cerf','Hamster','Poulpe','Baleine','Requin','Papillon','Escargot','Crocodile',
    'Tortue','Flamant','Paon','Perroquet','Herisson','Castor','Kangourou','Rhino','Hippo','Chameau','Cochon','Mouton','Cheval','Chat','Chien'];
  icons text[] := array['🦁','🦊','🐼','🦦','🦉','🐬','🐨','🐯','🐻','🐰','🐸','🐧','🦒','🦓','🐘','🐵','🐺','🦌','🐹','🐙','🐳','🦈','🦋','🐌',
    '🐊','🐢','🦩','🦚','🦜','🦔','🦫','🦘','🦏','🦛','🐫','🐷','🐑','🐴','🐱','🐶'];
  n int := array_length(names, 1);
  cnt int; picks int[]; k int; i int; s text; attempt int := 0;
begin
  loop
    attempt := attempt + 1;
    cnt := 2 + floor(random() * 2)::int;           -- 2 ou 3 animaux
    picks := '{}';
    while coalesce(array_length(picks, 1), 0) < cnt loop
      k := 1 + floor(random() * n)::int;
      if not (k = any (picks)) then picks := picks || k; end if;
    end loop;
    s := '';
    for i in 1..cnt loop
      if i = cnt then s := s || names[picks[i]];
      else s := s || left(names[picks[i]], greatest(3, ceil(char_length(names[picks[i]]) / 2.0)::int));
      end if;
    end loop;
    if attempt > 100 then s := names[picks[1]] || (1000 + floor(random() * 9000)::int)::text; end if;
    if not exists (select 1 from public.profiles where pseudo = s) then
      p_pseudo := s;
      p_icon := icons[picks[1]];
      return;
    end if;
  end loop;
end $$;

-- Utilisateur courant (profil créé à la première utilisation)
create or replace function public._me()
returns uuid language plpgsql volatile set search_path = '' as $$
declare u uuid := auth.uid(); np record; tries int := 0;
begin
  if u is null then raise exception 'Non authentifié' using errcode = 'P0001'; end if;
  if exists (select 1 from public.profiles where id = u) then return u; end if;
  loop
    tries := tries + 1;
    select * into np from public._new_pseudo();
    begin
      insert into public.profiles (id, pseudo, icon) values (u, np.p_pseudo, np.p_icon) on conflict (id) do nothing;
      exit;
    exception when unique_violation then
      if tries > 5 then raise; end if;
    end;
  end loop;
  return u;
end $$;

create or replace function public._lock_project(pid uuid, u uuid)
returns public.projects language plpgsql volatile set search_path = '' as $$
declare p public.projects;
begin
  select * into p from public.projects where id = pid for update;
  if not found or not exists (select 1 from public.members where project_id = pid and user_id = u) then
    raise exception 'Projet introuvable' using errcode = 'P0001';
  end if;
  return p;
end $$;

create or replace function public._touch(pid uuid)
returns void language sql volatile set search_path = '' as $$
  update public.projects set rev = nextval('public.rev_seq'), updated_at = now() where id = pid
$$;

-- ---------------------------------------------------------------------------------------------
-- Sérialisation
-- ---------------------------------------------------------------------------------------------

-- Blocage en cours d'une tâche : le commentaire qui l'explique (null si la tâche n'est pas bloquée)
create or replace function public._blocked_json(cid bigint)
returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object('id', c.id, 'user_id', c.user_id, 'pseudo', pr.pseudo, 'icon', pr.icon, 'body', c.body, 'at', c.created_at)
  from public.task_comments c left join public.profiles pr on pr.id = c.user_id where c.id = cid
$$;

create or replace function public._task_json(tid uuid)
returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object('id', t.id, 'version', t.version, 'fv', t.fv, 'data', t.data,
    'created_at', t.created_at, 'updated_at', t.updated_at, 'updated_by', t.updated_by,
    'blocked', public._blocked_json(t.blocked_comment))
  from public.tasks t where t.id = tid
$$;

create or replace function public._project_json(pid uuid)
returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', p.id, 'owner_id', p.owner_id, 'data', p.data, 'fv', p.fv, 'version', p.version, 'rev', p.rev,
    'created_at', p.created_at,
    'members', (select coalesce(jsonb_agg(jsonb_build_object('user_id', m.user_id, 'role', m.role, 'pseudo', pr.pseudo, 'icon', pr.icon)
                        order by m.joined_at, m.user_id), '[]'::jsonb)
                from public.members m join public.profiles pr on pr.id = m.user_id where m.project_id = p.id),
    'tasks', (select coalesce(jsonb_agg(jsonb_build_object('id', t.id, 'version', t.version, 'fv', t.fv, 'data', t.data,
                        'created_at', t.created_at, 'updated_at', t.updated_at, 'updated_by', t.updated_by,
                        'blocked', public._blocked_json(t.blocked_comment))
                        order by t.created_at, t.id), '[]'::jsonb)
              from public.tasks t where t.project_id = p.id))
  from public.projects p where p.id = pid
$$;

-- ---------------------------------------------------------------------------------------------
-- API (appelée par le navigateur)
-- ---------------------------------------------------------------------------------------------

-- Synchronisation : profil, présence, et instantanés des projets dont la révision a changé
create or replace function public.sync(p_known jsonb default '{}'::jsonb)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare u uuid := auth.uid(); created boolean;
begin
  if u is null then raise exception 'Non authentifié' using errcode = 'P0001'; end if;
  if p_known is null or jsonb_typeof(p_known) <> 'object' then p_known := '{}'::jsonb; end if;
  created := not exists (select 1 from public.profiles where id = u);
  perform public._me();
  update public.profiles set last_seen = now() where id = u and last_seen < now() - interval '10 seconds';
  return jsonb_build_object(
    'me', (select jsonb_build_object('id', id, 'pseudo', pseudo, 'icon', icon) from public.profiles where id = u),
    'created', created,
    'now', now(),
    'visible', coalesce((select jsonb_agg(m.project_id) from public.members m where m.user_id = u), '[]'::jsonb),
    'projects', coalesce((
      select jsonb_agg(public._project_json(p.id) order by p.created_at, p.id)
      from public.projects p join public.members m on m.project_id = p.id and m.user_id = u
      where coalesce((p_known ->> (p.id::text))::bigint, -1) <> p.rev), '[]'::jsonb),
    'presence', coalesce((
      select jsonb_object_agg(pr.id, pr.last_seen) from public.profiles pr
      where pr.id in (select m2.user_id from public.members m2 join public.members m1 on m1.project_id = m2.project_id where m1.user_id = u)), '{}'::jsonb));
end $$;

create or replace function public.create_project(p_id uuid, p_data jsonb, p_seed boolean default false)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare u uuid := public._me(); d jsonb;
begin
  if p_id is null then raise exception 'Identifiant invalide' using errcode = 'P0001'; end if;
  if exists (select 1 from public.projects where id = p_id) then
    if not exists (select 1 from public.members where project_id = p_id and user_id = u) then
      raise exception 'Identifiant déjà utilisé' using errcode = 'P0001';
    end if;
    return public._project_json(p_id);          -- relance idempotente
  end if;
  if (select count(*) from public.projects where owner_id = u) >= 30 then
    raise exception 'Limite de projets atteinte' using errcode = 'P0001';
  end if;
  d := public._norm_project(p_data);
  insert into public.projects (id, owner_id, data, updated_by) values (p_id, u, d, u);
  insert into public.members (project_id, user_id) values (p_id, u);
  if coalesce(p_seed, false) then
    insert into public.tasks (id, project_id, data, updated_by)
    select gen_random_uuid(), p_id,
           jsonb_build_object('title', left(o, 120), 'desc', '', 'category', 'conception', 'status', 'todo',
                              'assignees', '[]'::jsonb, 'start', '', 'due', ''), u
    from jsonb_array_elements_text(d -> 'objectives') with ordinality as x(o, n) where o <> '' order by n limit 20;
  end if;
  return public._project_json(p_id);
end $$;

create or replace function public.update_project(p_id uuid, p_base int, p_patch jsonb, p_force boolean default false)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare u uuid := public._me(); p public.projects; cand jsonb; conf text[]; newv int;
begin
  p := public._lock_project(p_id, u);
  if p.owner_id <> u then raise exception 'Action réservée au propriétaire' using errcode = 'P0001'; end if;
  perform public._check_keys(p_patch, array['name','description','objectives','scope','outOfScope','criteria','priority','start','end']);
  cand := public._norm_project(p.data || p_patch);
  conf := public._conflicts(p.data, cand, p.fv, p_patch, coalesce(p_base, 0));
  if cardinality(conf) > 0 and not coalesce(p_force, false) then
    return jsonb_build_object('status', 'conflict', 'conflicts', to_jsonb(conf), 'project', public._project_json(p_id));
  end if;
  if cand <> p.data then
    newv := p.version + 1;
    update public.projects set data = cand, fv = p.fv || public._changed_fv(p.data, cand, newv), version = newv,
           updated_by = u, updated_at = now(), rev = nextval('public.rev_seq') where id = p_id;
  end if;
  return jsonb_build_object('status', 'ok', 'project', public._project_json(p_id));
end $$;

create or replace function public.delete_project(p_id uuid)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare u uuid := public._me(); p public.projects;
begin
  p := public._lock_project(p_id, u);
  if p.owner_id <> u then raise exception 'Action réservée au propriétaire' using errcode = 'P0001'; end if;
  delete from public.projects where id = p_id;
  return jsonb_build_object('status', 'ok');
end $$;

-- Équipe -----------------------------------------------------------------------------------------

create or replace function public._drop_member(pid uuid, uid uuid, actor uuid)
returns void language plpgsql volatile set search_path = '' as $$
begin
  delete from public.members where project_id = pid and user_id = uid;
  update public.tasks t
     set data = jsonb_set(t.data, '{assignees}',
           coalesce((select jsonb_agg(a) from jsonb_array_elements(t.data -> 'assignees') a where a #>> '{}' <> uid::text), '[]'::jsonb)),
         fv = t.fv || jsonb_build_object('assignees', t.version + 1), version = t.version + 1,
         updated_at = now(), updated_by = actor
   where t.project_id = pid and t.data -> 'assignees' @> to_jsonb(uid::text);
  perform public._touch(pid);
end $$;

create or replace function public.set_member_role(p_project uuid, p_user uuid, p_role text)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare u uuid := public._me(); p public.projects;
begin
  p := public._lock_project(p_project, u);
  if p.owner_id <> u then raise exception 'Action réservée au propriétaire' using errcode = 'P0001'; end if;
  update public.members set role = public._txt(to_jsonb(p_role), 60) where project_id = p_project and user_id = p_user;
  if not found then raise exception 'Collaborateur introuvable' using errcode = 'P0001'; end if;
  perform public._touch(p_project);
  return jsonb_build_object('status', 'ok');
end $$;

create or replace function public.remove_member(p_project uuid, p_user uuid)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare u uuid := public._me(); p public.projects;
begin
  p := public._lock_project(p_project, u);
  if p.owner_id <> u then raise exception 'Action réservée au propriétaire' using errcode = 'P0001'; end if;
  if p_user = p.owner_id then raise exception 'Le propriétaire ne peut pas être retiré' using errcode = 'P0001'; end if;
  if not exists (select 1 from public.members where project_id = p_project and user_id = p_user) then
    raise exception 'Collaborateur introuvable' using errcode = 'P0001';
  end if;
  perform public._drop_member(p_project, p_user, u);
  return jsonb_build_object('status', 'ok');
end $$;

create or replace function public.leave_project(p_project uuid)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare u uuid := public._me(); p public.projects;
begin
  p := public._lock_project(p_project, u);
  if p.owner_id = u then raise exception 'Le propriétaire ne peut pas quitter son projet (supprimez-le)' using errcode = 'P0001'; end if;
  perform public._drop_member(p_project, u, u);
  return jsonb_build_object('status', 'ok');
end $$;

-- Invitations à usage unique -----------------------------------------------------------------------

create or replace function public.create_invite(p_project uuid, p_role text default '', p_days int default 7)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare u uuid := public._me(); p public.projects; token text; exp timestamptz; r text; pending int; inv uuid;
begin
  p := public._lock_project(p_project, u);
  if p.owner_id <> u then raise exception 'Action réservée au propriétaire' using errcode = 'P0001'; end if;
  r := public._txt(to_jsonb(coalesce(p_role, '')), 60);
  select count(*) into pending from public.invites
   where project_id = p_project and used_at is null and revoked_at is null and expires_at > now();
  if (select count(*) from public.members where project_id = p_project) + pending >= 10 then
    raise exception 'L’équipe est complète (invitations en attente comprises)' using errcode = 'P0001';
  end if;
  exp := now() + make_interval(days => greatest(1, least(coalesce(p_days, 7), 30)));
  token := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');   -- 64 hex, ~244 bits
  insert into public.invites (project_id, token_hash, role, created_by, expires_at)
  values (p_project, encode(sha256(convert_to(token, 'UTF8')), 'hex'), r, u, exp) returning id into inv;
  return jsonb_build_object('id', inv, 'token', token, 'role', r, 'expires_at', exp);
end $$;

create or replace function public.list_invites(p_project uuid)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare u uuid := public._me(); p public.projects;
begin
  p := public._lock_project(p_project, u);
  if p.owner_id <> u then raise exception 'Action réservée au propriétaire' using errcode = 'P0001'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('id', i.id, 'role', i.role, 'created_at', i.created_at, 'expires_at', i.expires_at)
                                    order by i.created_at)
                   from public.invites i
                   where i.project_id = p_project and i.used_at is null and i.revoked_at is null and i.expires_at > now()), '[]'::jsonb);
end $$;

create or replace function public.revoke_invite(p_invite uuid)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare u uuid := public._me(); inv public.invites; p public.projects;
begin
  select * into inv from public.invites where id = p_invite;
  if not found then raise exception 'Invitation introuvable' using errcode = 'P0001'; end if;
  p := public._lock_project(inv.project_id, u);
  if p.owner_id <> u then raise exception 'Action réservée au propriétaire' using errcode = 'P0001'; end if;
  update public.invites set revoked_at = now() where id = p_invite and used_at is null and revoked_at is null;
  return jsonb_build_object('status', 'ok');
end $$;

-- Utilisation d'un lien : atomique. Le verrou du projet sérialise les utilisations simultanées ;
-- la ré-lecture sous verrou garantit qu'un jeton ne sert qu'une fois. Si l'équipe est pleine, rien n'est consommé.
create or replace function public.redeem_invite(p_token text)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare u uuid := public._me(); inv public.invites; p public.projects; h text; bad constant text := 'Invitation invalide, expirée ou déjà utilisée';
begin
  if p_token is null or p_token !~ '^[0-9a-f]{64}$' then raise exception '%', bad using errcode = 'P0001'; end if;
  h := encode(sha256(convert_to(p_token, 'UTF8')), 'hex');
  select * into inv from public.invites where token_hash = h;
  if not found then raise exception '%', bad using errcode = 'P0001'; end if;
  select * into p from public.projects where id = inv.project_id for update;
  if not found then raise exception '%', bad using errcode = 'P0001'; end if;
  select * into inv from public.invites where id = inv.id for update;
  if exists (select 1 from public.members where project_id = p.id and user_id = u) then
    return jsonb_build_object('status', 'already', 'project', public._project_json(p.id));
  end if;
  if inv.used_at is not null or inv.revoked_at is not null or inv.expires_at <= now() then
    raise exception '%', bad using errcode = 'P0001';
  end if;
  if (select count(*) from public.members where project_id = p.id) >= 10 then
    raise exception 'L’équipe est complète' using errcode = 'P0001';
  end if;
  update public.invites set used_by = u, used_at = now() where id = inv.id;
  insert into public.members (project_id, user_id, role) values (p.id, u, inv.role);
  perform public._touch(p.id);
  return jsonb_build_object('status', 'joined', 'project', public._project_json(p.id));
end $$;

-- Tâches ------------------------------------------------------------------------------------------

create or replace function public.create_task(p_project uuid, p_id uuid, p_data jsonb)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare u uuid := public._me(); p public.projects; ex public.tasks;
begin
  p := public._lock_project(p_project, u);
  if p_id is null then raise exception 'Identifiant invalide' using errcode = 'P0001'; end if;
  select * into ex from public.tasks where id = p_id;
  if found then
    if ex.project_id <> p_project then raise exception 'Identifiant déjà utilisé' using errcode = 'P0001'; end if;
    return jsonb_build_object('status', 'ok', 'task', public._task_json(p_id));      -- relance idempotente
  end if;
  if (select count(*) from public.tasks where project_id = p_project) >= 500 then
    raise exception 'Limite de tâches atteinte' using errcode = 'P0001';
  end if;
  insert into public.tasks (id, project_id, data, updated_by) values (p_id, p_project, public._norm_task(p_data, p_project), u);
  perform public._touch(p_project);
  return jsonb_build_object('status', 'ok', 'task', public._task_json(p_id));
end $$;

create or replace function public.update_task(p_task uuid, p_base int, p_patch jsonb, p_force boolean default false)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare u uuid := public._me(); t public.tasks; p public.projects; cand jsonb; conf text[]; newv int;
begin
  select * into t from public.tasks where id = p_task;
  if not found then raise exception 'Tâche introuvable' using errcode = 'P0001'; end if;
  p := public._lock_project(t.project_id, u);
  select * into t from public.tasks where id = p_task for update;
  if not found then raise exception 'Tâche introuvable' using errcode = 'P0001'; end if;
  perform public._check_keys(p_patch, array['title','desc','category','status','assignees','start','due']);
  cand := public._norm_task(t.data || p_patch, t.project_id);
  conf := public._conflicts(t.data, cand, t.fv, p_patch, coalesce(p_base, 0));
  if cardinality(conf) > 0 and not coalesce(p_force, false) then
    return jsonb_build_object('status', 'conflict', 'conflicts', to_jsonb(conf), 'task', public._task_json(t.id));
  end if;
  if cand <> t.data then
    newv := t.version + 1;
    update public.tasks set data = cand, fv = t.fv || public._changed_fv(t.data, cand, newv), version = newv,
           updated_at = now(), updated_by = u where id = t.id;
    perform public._touch(t.project_id);
  end if;
  return jsonb_build_object('status', 'ok', 'task', public._task_json(t.id));
end $$;

create or replace function public.delete_task(p_task uuid, p_base int, p_force boolean default false)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare u uuid := public._me(); t public.tasks; p public.projects;
begin
  select * into t from public.tasks where id = p_task;
  if not found then return jsonb_build_object('status', 'ok'); end if;            -- déjà supprimée
  p := public._lock_project(t.project_id, u);
  select * into t from public.tasks where id = p_task for update;
  if not found then return jsonb_build_object('status', 'ok'); end if;
  if t.version <> coalesce(p_base, 0) and not coalesce(p_force, false) then
    return jsonb_build_object('status', 'conflict', 'conflicts', '[]'::jsonb, 'task', public._task_json(t.id));
  end if;
  delete from public.tasks where id = p_task;
  perform public._touch(t.project_id);
  return jsonb_build_object('status', 'ok');
end $$;

-- Discussion (par projet) ---------------------------------------------------------------------------

create or replace function public.post_message(p_project uuid, p_body text default null, p_gif text default null)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare u uuid := public._me(); b text; g text; mid bigint;
begin
  if not exists (select 1 from public.members where project_id = p_project and user_id = u) then
    raise exception 'Projet introuvable' using errcode = 'P0001';
  end if;
  if (select count(*) from public.messages where user_id = u and created_at > now() - interval '10 seconds') >= 6 then
    raise exception 'Trop de messages, patientez' using errcode = 'P0001';
  end if;
  if p_gif is not null then
    if char_length(p_gif) > 400 or p_gif !~ '^https://(media[0-9]*|i)\.giphy\.com/[A-Za-z0-9_\-/.]+$' then
      raise exception 'GIF non autorisé (liens Giphy HTTPS uniquement)' using errcode = 'P0001';
    end if;
    g := p_gif;
  else
    b := public._txt(to_jsonb(p_body), 500, true);
  end if;
  insert into public.messages (project_id, user_id, body, gif) values (p_project, u, b, g) returning id into mid;
  delete from public.messages where project_id = p_project
    and id <= coalesce((select id from public.messages where project_id = p_project order by id desc offset 200 limit 1), 0);
  return jsonb_build_object('status', 'ok', 'id', mid);
end $$;

-- Renvoie aussi les 10 messages précédant « p_after » : un message validé tardivement n'est ainsi jamais manqué (le client dédoublonne).
create or replace function public.chat_poll(p_project uuid, p_after bigint default 0)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare u uuid := public._me();
begin
  if not exists (select 1 from public.members where project_id = p_project and user_id = u) then
    raise exception 'Projet introuvable' using errcode = 'P0001';
  end if;
  return coalesce((
    select jsonb_agg(x order by (x ->> 'id')::bigint) from (
      select jsonb_build_object('id', m.id, 'user_id', m.user_id, 'pseudo', pr.pseudo, 'icon', pr.icon,
                                'body', m.body, 'gif', m.gif, 'created_at', m.created_at) as x
      from public.messages m left join public.profiles pr on pr.id = m.user_id
      where m.project_id = p_project and m.id > greatest(coalesce(p_after, 0) - 10, 0)
      order by m.id desc limit 200) s), '[]'::jsonb);
end $$;

-- ---------------------------------------------------------------------------------------------
-- Commentaires de tâche ----------------------------------------------------------------------------------

-- Ancienne signature (sans blocage) : remplacée par la version à 3 paramètres
drop function if exists public.add_comment(uuid, text);

-- p_block = true : le commentaire explique pourquoi la tâche est bloquée ; elle le reste jusqu'à unblock_task.
-- Un seul blocage à la fois : un nouveau blocage remplace le précédent.
create or replace function public.add_comment(p_task uuid, p_body text, p_block boolean default false)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare u uuid := public._me(); t public.tasks; b text; cid bigint;
begin
  select * into t from public.tasks where id = p_task;
  if not found or not exists (select 1 from public.members where project_id = t.project_id and user_id = u) then
    raise exception 'Tâche introuvable' using errcode = 'P0001';
  end if;
  b := public._txt(to_jsonb(p_body), 1000, true);
  if (select count(*) from public.task_comments where user_id = u and created_at > now() - interval '10 seconds') >= 6 then
    raise exception 'Trop de commentaires, patientez' using errcode = 'P0001';
  end if;
  if (select count(*) from public.task_comments where task_id = p_task) >= 100 then
    raise exception 'Limite de commentaires atteinte pour cette tâche' using errcode = 'P0001';
  end if;
  insert into public.task_comments (task_id, project_id, user_id, body, is_block)
    values (p_task, t.project_id, u, b, coalesce(p_block, false)) returning id into cid;
  if coalesce(p_block, false) then
    perform public._lock_project(t.project_id, u);
    update public.tasks set blocked_comment = cid where id = p_task;
    perform public._touch(t.project_id);
  end if;
  return jsonb_build_object('status', 'ok', 'id', cid);
end $$;

-- Modification du texte d'un commentaire : son auteur seulement
create or replace function public.edit_comment(p_comment bigint, p_body text)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare u uuid := public._me(); c public.task_comments; b text;
begin
  select * into c from public.task_comments where id = p_comment;
  if not found or not exists (select 1 from public.members where project_id = c.project_id and user_id = u) then
    raise exception 'Commentaire introuvable' using errcode = 'P0001';
  end if;
  if c.user_id is distinct from u then
    raise exception 'Seul l''auteur peut modifier son commentaire' using errcode = 'P0001';
  end if;
  b := public._txt(to_jsonb(p_body), 1000, true);
  perform public._lock_project(c.project_id, u);
  update public.task_comments set body = b, edited_at = now() where id = p_comment;
  if exists (select 1 from public.tasks where id = c.task_id and blocked_comment = p_comment) then
    perform public._touch(c.project_id);   -- le motif de blocage est affiché sur la tâche
  end if;
  return jsonb_build_object('status', 'ok');
end $$;

-- Suppression d'un commentaire : son auteur seulement. Supprimer le commentaire de blocage débloque la tâche.
create or replace function public.delete_comment(p_comment bigint)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare u uuid := public._me(); c public.task_comments;
begin
  select * into c from public.task_comments where id = p_comment;
  if not found or not exists (select 1 from public.members where project_id = c.project_id and user_id = u) then
    raise exception 'Commentaire introuvable' using errcode = 'P0001';
  end if;
  if c.user_id is distinct from u then
    raise exception 'Seul l''auteur peut supprimer son commentaire' using errcode = 'P0001';
  end if;
  perform public._lock_project(c.project_id, u);
  delete from public.task_comments where id = p_comment;
  if exists (select 1 from public.tasks where id = c.task_id and blocked_comment = p_comment) then
    update public.tasks set blocked_comment = null where id = c.task_id;
    perform public._touch(c.project_id);
  end if;
  return jsonb_build_object('status', 'ok');
end $$;

-- Déblocage d'une tâche : tout membre du projet (le commentaire de blocage reste dans l'historique)
create or replace function public.unblock_task(p_task uuid)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare u uuid := public._me(); t public.tasks;
begin
  select * into t from public.tasks where id = p_task;
  if not found or not exists (select 1 from public.members where project_id = t.project_id and user_id = u) then
    raise exception 'Tâche introuvable' using errcode = 'P0001';
  end if;
  perform public._lock_project(t.project_id, u);
  if t.blocked_comment is not null then
    update public.tasks set blocked_comment = null where id = p_task;
    perform public._touch(t.project_id);
  end if;
  return jsonb_build_object('status', 'ok');
end $$;

create or replace function public.list_comments(p_task uuid)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare u uuid := public._me(); t public.tasks;
begin
  select * into t from public.tasks where id = p_task;
  if not found or not exists (select 1 from public.members where project_id = t.project_id and user_id = u) then
    raise exception 'Tâche introuvable' using errcode = 'P0001';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', c.id, 'user_id', c.user_id, 'pseudo', pr.pseudo, 'icon', pr.icon,
                                        'body', c.body, 'created_at', c.created_at, 'edited_at', c.edited_at,
                                        'is_block', c.is_block, 'active_block', coalesce(c.id = t.blocked_comment, false)) order by c.id)
    from public.task_comments c left join public.profiles pr on pr.id = c.user_id
    where c.task_id = p_task), '[]'::jsonb);
end $$;

-- ---------------------------------------------------------------------------------------------
-- Droits d'exécution : uniquement les fonctions d'API, uniquement pour « authenticated »
-- ---------------------------------------------------------------------------------------------

revoke execute on all functions in schema public from public, anon, authenticated;

grant execute on function
  public.sync(jsonb),
  public.create_project(uuid, jsonb, boolean),
  public.update_project(uuid, int, jsonb, boolean),
  public.delete_project(uuid),
  public.set_member_role(uuid, uuid, text),
  public.remove_member(uuid, uuid),
  public.leave_project(uuid),
  public.create_invite(uuid, text, int),
  public.list_invites(uuid),
  public.revoke_invite(uuid),
  public.redeem_invite(text),
  public.create_task(uuid, uuid, jsonb),
  public.update_task(uuid, int, jsonb, boolean),
  public.delete_task(uuid, int, boolean),
  public.post_message(uuid, text, text),
  public.chat_poll(uuid, bigint),
  public.add_comment(uuid, text, boolean),
  public.edit_comment(bigint, text),
  public.delete_comment(bigint),
  public.unblock_task(uuid),
  public.list_comments(uuid)
to authenticated;
