-- `nimba-publisher migrate` runs each version once, in order. Never edit a version that has been released: add the next one below it.

-- version 1

-- Pictures that operators upload, by the SHA-256 of their bytes.
create table images (
  hash text primary key check (hash ~ '^[0-9a-f]{64}$'),
  type text not null,
  bytes bytea not null
);

-- What the whole site says about itself, and its limits. It has one row.
create table site (
  one_row boolean primary key default true check (one_row),
  name text not null default 'Nimba Publisher',
  company text,
  welcome text,
  copyright text,
  logo text references images,
  favicon text references images,
  -- The package version that holds the site's Salesforce app. An org accepts sign-ins from an External Client App only once it is installed there.
  sign_in_package text check (sign_in_package ~ '^04t[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$'),
  -- A visitor accepts it before this site makes an org for them.
  scratch_org_agreement text,
  scratch_orgs_a_day integer not null default 20 check (scratch_orgs_a_day >= 0),
  longest_queue integer not null default 100 check (longest_queue > 0),
  -- How long step logs and error messages stay. They can name things in a customer's org.
  log_days integer not null default 90 check (log_days > 0)
);
insert into site default values;

create domain slug as text check (value ~ '^[A-Za-z0-9_-]+$');
create domain org_kind as text check (value in ('scratch', 'sandbox', 'production'));

-- Which orgs may see a restricted product or plan. The instructions are for everyone else.
create table allowlists (
  slug slug primary key,
  instructions text,
  org_kinds text[] not null default '{}' check (org_kinds <@ '{production,sandbox,scratch}')
);
create table allowed_orgs (
  allowlist slug not null references allowlists on update cascade on delete cascade,
  org_id text not null check (org_id ~ '^00D[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$'),
  note text,
  primary key (allowlist, org_id)
);

-- The first 15 characters name an org. The other three only help systems that ignore case.
create function may_see(list text, org text, kind text) returns boolean language sql stable as $$
  select list is null
    or exists (select from allowlists where slug = list and kind = any (org_kinds))
    or exists (select from allowed_orgs where allowlist = list and left(org_id, 15) = left(org, 15))
$$;

create table categories (
  slug slug primary key,
  title text not null,
  description text,
  position integer not null default 0,
  listed boolean not null default true
);

-- What customers can install. The slug is part of its links.
create table products (
  slug slug primary key,
  title text not null,
  summary text,
  description text not null,
  category slug references categories on update cascade,
  position integer not null default 0,
  listed boolean not null default true,
  visible_to slug references allowlists on update cascade,
  icon text references images,
  color text check (color ~ '^#[0-9a-f]{6}$'),
  image text references images,
  agreement text,
  error_message text
);
create table old_product_slugs (
  slug slug primary key,
  product slug not null references products on update cascade on delete cascade
);

-- One way to install a product, such as a full install or an upgrade. It stays the same from version to version.
create table plans (
  product slug not null references products on update cascade,
  slug slug not null,
  title text not null,
  tier text not null default 'additional' check (tier in ('primary', 'secondary', 'additional')),
  position integer not null default 0,
  listed boolean not null default true,
  visible_to slug references allowlists on update cascade,
  org_kinds text[] not null default '{production,sandbox,scratch}' check (org_kinds <@ '{production,sandbox,scratch}'),
  preflight_message text,
  post_install_message text,
  error_message text,
  -- A Salesforce scratch org definition. With one, this site can make an org to try the plan in.
  scratch_definition jsonb,
  scratch_days integer not null default 7 check (scratch_days between 1 and 30),
  tested boolean not null default true,
  primary key (product, slug)
);
create unique index one_plan_of_a_tier on plans (product, tier) where tier <> 'additional';
create table old_plan_slugs (
  product slug not null,
  slug slug not null,
  plan slug not null,
  primary key (product, slug),
  foreign key (product, plan) references plans on update cascade on delete cascade
);

create table versions (
  product slug not null references products on update cascade,
  version text not null check (version <> 'latest'),
  description text,
  beta boolean not null default false,
  listed boolean not null default true,
  added_at timestamptz not null default now(),
  primary key (product, version)
);

-- One plan of one version. The files stay in a folder that both processes can read.
create table releases (
  digest text primary key check (digest ~ '^[0-9a-f]{64}$'),
  product slug not null,
  plan slug not null,
  version text not null,
  directory text not null,
  steps jsonb not null,
  -- What this release adds to the messages of its plan.
  messages jsonb not null default '{}',
  -- `user` is an org that the customer has, and `devhub` one that this site makes.
  org_providers text[] not null default '{user,devhub}',
  added_at timestamptz not null default now(),
  unique (product, plan, version),
  foreign key (product, plan) references plans on update cascade deferrable initially deferred,
  foreign key (product, version) references versions on update cascade deferrable initially deferred
);

-- The version that a product's `latest` links lead to: the one added last, among those that are listed and not a beta.
create function latest_version(name text) returns text language sql stable as $$
  select version from versions v where product = name and listed and not beta
    and exists (select from releases r join plans l on l.product = r.product and l.slug = r.plan where r.product = v.product and r.version = v.version and l.listed)
  order by added_at desc limit 1
$$;

-- Where an admin signs in. The worker sends the client secret there, so a My Domain must be Salesforce's own.
create domain login as text check (value in ('production', 'sandbox') or value ~ '^([a-z0-9-]+\.)+my\.salesforce\.com$');

-- What one visitor did lately, to limit it.
create table attempts (
  kind text not null,
  visitor text not null,
  at timestamptz not null default now()
);
create index on attempts (kind, visitor, at);

-- One admin's sign-in to one org. Only the worker holds the key that opens the token.
create table org_connections (
  id uuid primary key,
  org_id text not null,
  org_name text not null default '',
  org_kind org_kind not null,
  namespace text,
  username text not null,
  login login not null,
  instance_url text not null default '',
  -- `signup` is Salesforce's own app, which signs this site in to the orgs it makes.
  app text not null default 'site' check (app in ('site', 'signup')),
  administers boolean not null,
  sealed_refresh_token bytea not null,
  signed_in_at timestamptz not null default now(),
  -- The operator's Dev Hub, where this site makes scratch orgs. It stays signed in.
  dev_hub boolean not null default false,
  unique (id, org_id)
);
create unique index one_dev_hub on org_connections (dev_hub) where dev_hub;

create table installs (
  id uuid primary key,
  release_digest text not null references releases,
  org_id text not null,
  connection_id uuid,
  -- `active` is queued or running. `waiting` needs the operator to settle a step.
  status text not null default 'active' check (status in ('active', 'waiting', 'done', 'failed', 'cancelled')),
  cancel_requested boolean not null default false,
  message text,
  -- What the admin accepted, word for word.
  agreement text,
  warnings text[] not null default '{}',
  -- The steps and flows that a check hid in this org.
  hidden text[] not null default '{}',
  -- The secret part of the link that shows this install to people outside the org.
  share_id uuid unique,
  lease uuid,
  lease_until timestamptz,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  -- An install works only in the org its connection signed in to.
  foreign key (connection_id, org_id) references org_connections (id, org_id) on delete set null (connection_id),
  check (connection_id is not null or status in ('done', 'failed', 'cancelled')),
  check ((finished_at is not null) = (status in ('done', 'failed', 'cancelled'))),
  check ((lease is null) = (lease_until is null)),
  check (lease is null or status = 'active')
);
create unique index one_install_in_an_org on installs (org_id) where status in ('active', 'waiting');
create index on installs (connection_id);
create index on installs (release_digest, finished_at) where status = 'done';

create table install_events (
  id bigint generated always as identity primary key,
  install_id uuid not null references installs,
  event jsonb not null,
  at timestamptz not null default now()
);
create index on install_events (install_id, id);

-- What the tasks of a step said while they ran.
create table step_logs (
  id bigint generated always as identity primary key,
  install_id uuid not null references installs,
  step text not null,
  lines text not null,
  at timestamptz not null default now()
);
create index on step_logs (install_id, id);

-- An org that this site makes in the operator's Dev Hub, for a visitor or to test a release.
create table scratch_orgs (
  id uuid primary key,
  release_digest text not null references releases,
  purpose text not null check (purpose in ('visit', 'test')),
  -- Salesforce sends the login to it. It is deleted once the org exists.
  email text,
  agreement text,
  -- `requested` was never sent to Salesforce. `creating` may have been.
  status text not null default 'requested' check (status in ('requested', 'creating', 'ready', 'failed', 'deleting', 'deleted')),
  message text,
  request_id text,
  org_id text,
  connection_id uuid references org_connections on delete set null,
  -- Install the release as soon as its checks have passed.
  installs boolean not null,
  install_id uuid references installs,
  claimed_until timestamptz,
  requested_at timestamptz not null default now(),
  sent_at timestamptz,
  expires_at timestamptz
);
create index on scratch_orgs (connection_id);

-- Whether a release may be installed through a connection. Each statement that starts work asks. An org that this site made for the release always may.
create function may_install(release text, connection uuid) returns boolean language sql stable as $$
  select exists (
    select from releases r join products p on p.slug = r.product join plans l on l.product = r.product and l.slug = r.plan join org_connections c on c.id = connection
    where digest = release and (exists (select from scratch_orgs s where s.connection_id = c.id and s.release_digest = digest)
      or app = 'site' and 'user' = any (org_providers) and org_kind = any (org_kinds) and may_see(p.visible_to, c.org_id, org_kind) and may_see(l.visible_to, c.org_id, org_kind)))
$$;

-- A browser. It has a connection once the worker has exchanged the code that Salesforce gave it, or has made it an org.
create table sessions (
  token_hash bytea primary key,
  -- Matches Salesforce's answer to this browser. Cleared when the answer comes, so it counts once.
  state text,
  verifier text not null,
  login login not null,
  return_to text not null,
  code text,
  error text,
  -- The org does not have the site's app.
  app_missing boolean not null default false,
  connection_id uuid references org_connections on delete cascade,
  scratch_org uuid references scratch_orgs on delete cascade,
  expires_at timestamptz not null,
  -- When it ends even if it is used.
  ends_at timestamptz not null default now() + interval '8 hours'
);
create index on sessions (connection_id);

-- The publisher's checks, run in the org of one sign-in. An install starts only after recent ones without an error.
create table preflights (
  id uuid primary key,
  release_digest text not null references releases,
  connection_id uuid not null references org_connections on delete cascade,
  requested_at timestamptz not null default now(),
  claimed_until timestamptz,
  findings jsonb,
  checked_at timestamptz,
  unique (release_digest, connection_id),
  check ((findings is null) = (checked_at is null))
);
create index on preflights (connection_id);

-- Who may use the admin API. The token itself is shown once and never saved.
create table api_tokens (
  name slug primary key,
  token_hash bytea not null unique,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

-- The worker processes that are alive.
create table workers (
  id uuid primary key,
  seen_at timestamptz not null default now()
);
