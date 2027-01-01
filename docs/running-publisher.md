# Run the publisher website

This guide is for the person who runs the website. [Publisher website](publisher.md) explains how to prepare a release for it.

```mermaid
flowchart LR
  customer[Customer's browser] --> proxy[Your HTTPS proxy] --> web
  web[nimba-publisher web] <--> db[(PostgreSQL 17)]
  worker[nimba-publisher worker] <--> db
  worker --> salesforce[Salesforce]
  releases[/Release folders/] --> worker
```

Only the worker can read the client secret and open saved Salesforce tokens. Run as many workers as you need. Each runs up to four installs at a time, and if one dies, another takes over its installs within about 30 seconds.

## Prepare Salesforce

1. Create an External Client App. Set its callback to `<PUBLIC_URL>/oauth/callback`, allow the scopes `api` and `refresh_token`, require PKCE and the client secret, and leave JWT access tokens off.
2. Put the app in a package, because an org accepts sign-ins from an External Client App only after the app is installed there.
3. When the website runs, give it the package version, as in `nimba-publisher set site sign_in_package=04t...`. An admin whose org does not have the app then gets a link to install it.

## Start it with Docker

`hosted/compose.yml` starts PostgreSQL, creates the tables, and runs the website and one worker. Save these settings in a file that only you can read, such as `publisher.env`:

```bash
PUBLIC_URL=https://install.example.com
POSTGRES_PASSWORD=       # letters and digits, such as the output of: openssl rand -hex 16
SALESFORCE_CLIENT_ID=
SALESFORCE_CLIENT_SECRET=
TOKEN_KEY=               # the output of: openssl rand -base64 32
CLIENT_IP_HEADER=X-Forwarded-For
FILES_DIR=/srv/publisher # full path of a folder for your releases, pictures and texts
```

The website can read everything in `FILES_DIR`, so keep `publisher.env` in another folder.

Then start it:

```bash
docker compose --env-file publisher.env -f hosted/compose.yml up -d --build
```

The website listens on `127.0.0.1:3000`. Point your HTTPS proxy at it, and make the proxy add the visitor's address to the header that `CLIENT_IP_HEADER` names. Without that header, all visitors share the limits for sign-ins and new scratch orgs. Sign-in works only over HTTPS, except on `localhost`.

Run the commands below in the `web` container, as in `docker compose --env-file publisher.env -f hosted/compose.yml exec web nimba-publisher list products`. They find files by their path in `FILES_DIR`: `releases/1.0.0` is the folder `/srv/publisher/releases/1.0.0`.

To upgrade, get the new source and run the `up` command again. It also updates the tables. The website and the worker refuse to start on tables of another version.

Without Docker, run `nimba-publisher migrate`, then `web` and `worker`, with the [settings](publisher.md#settings) in their environment. Both must see each release folder at the same path, and the worker must be able to write in it.

## Offer a product

```bash
nimba-publisher set products/volunteer-app title="Volunteer App" description="Plan shifts and track hours."
nimba-publisher add-release volunteer-app releases/1.0.0
```

`add-release` prints a link to this version and a link that always leads to the latest one. With `RELEASES_DIR` set, as in the Docker setup, it copies the release there. Without it, the release folder must stay where it is.

`--beta` marks the version as a beta and keeps it out of the link to the latest version. `--unlisted` shows the version only to people who have its link. When a beta is ready for everyone, run `nimba-publisher set versions/volunteer-app/1.0.0 beta=false`.

## Change what customers see

`set` adds or changes a record, `list` shows records, and `remove` deletes one that nothing uses. `description=@about.md` reads a value from a file, and `summary=` clears it. Longer texts, except the description of a version, can use headings, lists, bold, italics, code and links in Markdown.

| Path | Fields |
|---|---|
| `site` | `name`, `company`, `welcome`, `copyright`, `logo`, `favicon`, `sign_in_package`, `scratch_org_agreement`, `scratch_orgs_a_day`, `longest_queue`, `log_days` |
| `categories/<slug>` | `title`, `description`, `position`, `listed` |
| `products/<slug>` | `title`, `summary`, `description`, `category`, `position`, `listed`, `visible_to`, `icon`, `color`, `image`, `agreement`, `error_message` |
| `plans/<product>/<slug>` | `title`, `tier`, `position`, `listed`, `visible_to`, `org_kinds`, `preflight_message`, `post_install_message`, `error_message`, `scratch_definition`, `scratch_days`, `tested` |
| `versions/<product>/<version>` | `description`, `beta`, `listed` |
| `allowlists/<slug>` | `instructions`, `org_kinds` |
| `allowed-orgs/<allowlist>/<org ID>` | `note` |

- To rename a product, a plan, a category or an allowlist, set its `slug`. Earlier links to a product or a plan lead to its new address.
- A picture is a PNG, JPEG, GIF, WebP or ICO file of up to 1 MB, as in `icon=@icon.png`.
- An admin must accept the `agreement` before each install. The install keeps the text that they accepted.

### Several ways to install a version

A plan is one way to install a product, such as a full install or an upgrade. The first release you add makes a plan named `install`. To offer another one, add the plan and then a release for it:

```bash
nimba-publisher set plans/volunteer-app/upgrade title="Upgrade from 1.x" tier=secondary
nimba-publisher add-release volunteer-app releases/2.0.0-upgrade --plan upgrade
```

The product page shows the plan with the tier `primary` as its main button. If a release carries its own `plan`, `add-release` uses that and takes the title and tier from it.

### Limit who can install

```bash
nimba-publisher set allowlists/pilots instructions="Write to pilots@example.com to take part."
nimba-publisher set allowed-orgs/pilots/00D000000000001 note="Our first pilot"
nimba-publisher set products/volunteer-app visible_to=pilots
```

Everyone else sees the title and the instructions, and can sign in. An allowlist with `org_kinds=sandbox,scratch` also lets in every org of those kinds. `org_kinds` on a plan limits where it can be installed, for everyone. A Developer Edition org counts as `production`.

## Let visitors try a product in a new org

1. Sign in to your Dev Hub on the page of any release, then run `nimba-publisher use-dev-hub <your username>`. The website stays signed in to it.
2. Give the plan a scratch org definition: `nimba-publisher set plans/volunteer-app/install scratch_definition=@orgs/dev.json scratch_days=7`.

The release page then offers to create an org. If the release carries its own `plan`, publish it with `allowed_org_providers: [user, devhub]`, because the default allows only the customer's own org.

Salesforce emails the login to the visitor. If the release has no optional steps, it installs as soon as its checks pass without a warning. A visitor can ask for three orgs a day, and `scratch_orgs_a_day` limits all visitors and tests together. A restricted product or plan makes no orgs for visitors.

`nimba-publisher test-releases` installs the main plan of each product's latest version in a new scratch org, then deletes the org. It exits with an error if an install does not finish, so you can run it every night from a scheduler. It tests each main plan that has a `scratch_definition`. Set `tested=false` on a plan to leave it out. If the tests need more orgs than `scratch_orgs_a_day` still allows, the command starts none and exits with an error.

## Help a customer

An admin who needs help sends you the number of their install.

```bash
nimba-publisher show-install <install>
nimba-publisher list installs status=failed since=2027-01-01
nimba-publisher cancel <install>
```

`show-install` prints every event and the log of each step. When an install waits because [a step stopped partway](publisher.md#when-a-step-stops-partway), settle that step.

If a page shows a reference instead of an answer, search the website's log for it.

## Use the admin API

`nimba-publisher add-token ci --days 90` prints a token once. Send it as `Authorization: Bearer <token>`. `nimba-publisher remove tokens/ci` ends it.

| Request | Does |
|---|---|
| `GET /admin/<path>` | Lists or shows records, with the same paths and filters as `list` |
| `PATCH /admin/<path>` | Sets the fields in a JSON object |
| `DELETE /admin/<path>` | Removes a record |
| `POST /admin/releases?product=<slug>` | Offers the release in the body, a zip file with `release.json` at its top. `plan`, `beta=true` and `listed=false` work as in `add-release`. |
| `GET /admin/metrics` | Gives numbers for Prometheus |

Uploads need `RELEASES_DIR`, a folder that the website can write to and the worker can read and write at the same path. The Docker setup has one. A token can offer any release to your customers, so keep it as safe as a password. If only your own network should reach `/admin/`, block it in your proxy.

Every page a customer sees is also available as JSON, under `/api` and the path of the page.

## Watch it

- `GET /health` answers 200 when the website reaches the database and a worker has reported in the last minute, and 503 otherwise.
- The worker writes one line of JSON when an install ends or pauses. A paused one has the status `waiting`.
- `nimba_installs_queued` and `nimba_install_queue_seconds` in the metrics show whether you need another worker. When `longest_queue` installs are waiting, the website takes no more.

The worker cleans up each minute. It revokes and deletes sign-ins that nothing needs. After `log_days`, 90 by default, it deletes the logs and error messages of an install and keeps the rest of its record. Back up the database, the release folders and `TOKEN_KEY`.
