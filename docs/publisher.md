# Publisher website

A customer's admin opens the link to a product or a release, signs in to their org, reviews the steps and checks, and installs it. The install continues if they close the page.

## What runs

Two processes share one PostgreSQL 17 database and the release folders. Both must see each release folder at the same path, and the worker must be able to write in it.

- `nimba-publisher web` serves the pages. Put it behind a proxy that provides HTTPS.
- `nimba-publisher worker` finishes sign-ins and runs installs, up to four at a time. You can run several. If one dies, another takes over its installs within about 30 seconds.

[Run the publisher website](running-publisher.md) explains how to set it up, change what it shows and help customers.

## Products and releases

`nimba publisher` is part of the Nimba command line and publishes releases. `nimba-publisher` runs the website and manages what it offers.

```bash
nimba-publisher set products/volunteer-app title="Volunteer App" description="Plan shifts and track hours."
nimba publisher publish setup --version 1.0.0 --out releases/1.0.0
nimba-publisher add-release volunteer-app releases/1.0.0
```

`add-release` prints two links: one to this version, and one that always leads to the latest version, which is the last one you added that is neither a beta nor unlisted. `set` also changes a product, and `nimba-publisher list products` shows them all.

## What customers see of a flow

Every step needs a name for customers. `nimba publisher publish` lists the steps that have only the name of their task, and `add-release` refuses them. Set the name in `ui_options` in `nimba.yml`:

```yaml
flows:
  setup:
    steps:
      1:
        task: deploy
        ui_options: { name: Add the volunteer app }
      2:
        task: execute_anon
        options: { path: scripts/sample-volunteers.apex }
        when: org_config.scratch
        ui_options:
          name: Add sample volunteers
          description: Ten people and two events to try the app with.
          status: optional
```

| `status` | Meaning |
|---|---|
| `required` | Always installed. This is the default. |
| `recommended` | The admin can leave it out. It starts selected. |
| `optional` | The admin can leave it out. It starts unselected. |

On the command line, `nimba publisher install` runs every step except the ones you give to `--skip`.

`kind` says what a step puts in the org: `metadata`, `onetime` for Apex that runs once, `managed` for a package, `data`, or `other`. Tasks that deploy or install a package set it themselves, and the default for the rest is `other`.

Some steps come with a name:

- `install_managed` is named after the package and version, as in "Install Volunteers 1.2".
- `update_dependencies` becomes one step for each package or folder of source.
- `deploy_pre` and `deploy_post` become one step for each folder they deploy.

Packages are installed in the versions that were current when you published the release.

To describe steps inside a nested flow, put `ui_options` on the step that runs the flow, under the name of each task. For a task that becomes several steps, go one level deeper, to the name of the deployed folder or the number of the dependency, counted from 1. What a step inside the flow says about itself wins.

For example, if the flow `finish` runs `assign_permission_sets` and `deploy_post`:

```yaml
      3:
        flow: finish
        ui_options:
          assign_permission_sets: { name: Give you access }
          deploy_post:
            reports: { name: Add the reports, status: optional }
```

A `when` is decided in the customer's org when the install reaches the step. It can read the org and the settings under `project`, which are saved in the release as they were when you published it.

## Plans

`plan` describes the release as a whole. To offer several plans of one version, publish one flow for each, and give each its own `slug` and `tier`. `nimba import` converts the plans of a CumulusCI project, with their checks, messages and step names.

```yaml
flows:
  setup:
    plan:
      title: Set up Volunteers
      preflight_message: The setup takes about ten minutes.
```

| Setting | Meaning |
|---|---|
| `title` | The plan's name. Required. |
| `slug` | The plan's name in links: letters, digits, `_` and `-`. The default is `install`. |
| `tier` | `primary` (the default), `secondary` or `additional`. A product can have one primary plan, one secondary plan and any number of additional ones. |
| `is_listed` | Set `false` for a plan that only people with its link can find. The website reads this from the first release of a plan. To change it later, run `nimba-publisher set plans/<product>/<slug> listed=false`. |
| `allowed_org_providers` | `[user]`, the default, for the customer's own org. `[devhub]` for a scratch org that the website makes, or on the command line, any scratch org. List both to allow either. |
| `preflight_message` | Shown before the install. |
| `post_install_message` | Shown after an install that finished. |
| `error_message` | Shown when an install failed or waits for a person. |

The website shows the messages as Markdown.

## Checks before an install

Put `checks` on a flow or on a step. Each has a `when`, an `action`, and the `message` that the admin reads.

```yaml
flows:
  setup:
    checks:
      - when: "'npsp' not in org_config.installed_packages"
        action: error
        message: Install the Nonprofit Success Pack first.
```

| `action` | When the condition is true |
|---|---|
| `error` | The release cannot be installed. |
| `warn` | The admin sees the message and can still install. |
| `skip` | The step or nested flow is left out. |
| `hide` | The step or nested flow is left out, and the admin does not see it. |
| `optional` | The admin can leave out the step or nested flow. |

An ordinary run of a flow follows its checks too, but it runs an `optional` step. Set `release_only: true` on a check that should count only in a release. `nimba import` sets it on the checks in a CumulusCI flow, because `cci flow run` ignores them:

```yaml
  customer_org:
    steps:
      1:
        task: deploy_layouts
        checks:
          - when: "'npsp' not in tasks.get_installed_packages()"
            action: hide
            release_only: true
```

A condition can also call one of Nimba's check tasks, such as `not tasks.check_chatter_enabled()` or `'SFDC' in tasks.get_available_licenses()`. `nimba task list` shows them under Checks. Options go in the call, as in `tasks.check_org_settings_value(settings_type='ChatterSettings', settings_field='IsChatterEnabled', value=True)`. The release saves each call with its options and the project files it reads. It cannot hold a check that you wrote yourself.

The checks run in the customer's org when the admin opens the release, before Install is offered. Their result counts for 10 minutes. They run again when the install starts, and an error stops it before its first step.

Every check looks at the org as it is before the first step. The checks of a step run even if its own `when` is false, or the admin leaves it out.

## When a step fails

`ignore_failure`, `retries`, `retryDelay`, `retryOn` and the hooks `on_start`, `on_success`, `on_failure` and `finally` mean the same in an install as in `nimba flow run`. When someone continues a failed install, its finished steps stay done, but the flows around the failed step run their `on_start`, `on_failure` and `finally` hooks again when they apply. A failure that was ignored is not tried again.

Retries and hooks can run a task twice, which is safe only if the task checks the org first or sets a final state, as `deploy` does. For other tasks, such as `execute_anon`, `publish` refuses:

- `retries` on the step or on a flow around it;
- a place in `on_start`, `on_failure` or `finally`.

Cancelling an install runs no hooks. If the install is interrupted during a step that a person has to check, the hooks wait for their decision. If the step itself fails, `on_failure` and `finally` run first, and then the install waits.

## When a step stops partway

A step that is not safe to repeat can fail or be interrupted after it sent a change to the org. The install then waits for a person, unless the step failed and has `ignore_failure`. If Salesforce refused every change, as it does with Apex that does not compile, nobody has to look: the install fails, and can be continued. Apex that throws an exception needs a person, because Salesforce undoes its changes to records, but not a callout or an event that is published immediately.

If a worker dies during a step that is safe to repeat, another worker runs the step again. After three interruptions in a row, the install waits.

When an install waits, the admin's page shows an install number and a step to send you. The website starts no other install in that org until you settle the step, but someone can still start one from the command line. Look in the org, then run one of these:

```bash
nimba-publisher settle <install> <step> --reason "The records exist." --done
nimba-publisher settle <install> <step> --reason "Nothing was created."
```

The first continues after the step. The second runs the step again. For an install from the command line, use `nimba publisher settle <folder> <step> --org <name>` with the same options, then install again.

## Steps from other repositories

A release can hold flows and task settings from the repositories under `sources`. It holds the files they need and records the commit they came from, so an install never contacts the repository. Every task must use one of Nimba's own classes. Tasks that you or another repository wrote in code cannot be published.

On your step that runs a flow from the repository `shared`, `ui_options` go under names such as `shared:deploy`.

## One install at a time

Two installs cannot run in an org at once, whether they come from the website, the command line or two copies of a release folder. The second one stops before its first step and says that another install is running. While an install runs, the org holds a `MetadataContainer` record named `NimbaInstall`, because Salesforce allows only one of each name. The record does not appear in Setup, and the install deletes it at the end.

- If the computer running an install crashes, the record stays until the next install takes over. A different install first watches the record for about 90 seconds. Continuing the same install does not wait.
- An install that failed, or that waits for a person, does not hold the org, so another can start. The website is stricter: while one of its installs waits, it starts no other in that org.
- If the org or the user has no access to `MetadataContainer`, the install prints a warning and continues without this protection.
- The record stops only Nimba. Other tools and people can still change the org.

## Settings

| Environment variable | Needed by | Value |
|---|---|---|
| `DATABASE_URL` | every command | PostgreSQL connection URL |
| `PUBLIC_URL` | `web`, `worker`, and the commands that print links | The site's address, starting with `https://` |
| `SALESFORCE_CLIENT_ID` | `web`, `worker` | From your External Client App |
| `SALESFORCE_CLIENT_SECRET` | `worker` only | From the same app |
| `TOKEN_KEY` | `worker` only | 32 random bytes in base64. If you change it, everyone must sign in again. |
| `HOST`, `PORT` | `web` | Where to listen. The default is `127.0.0.1` and `3000`. |
| `CLIENT_IP_HEADER` | `web`, behind a proxy | The header in which your proxy puts the visitor's address, such as `X-Forwarded-For`. Without it, all visitors share the limits for sign-ins and new scratch orgs. |
| `RELEASES_DIR` | `web`, for uploads through the admin API. Optional for `add-release`. | Where to keep a copy of each release: a folder that `web` and `add-release` can write to, and `worker` can read and write at the same path |

In the External Client App, set the callback to `<PUBLIC_URL>/oauth/callback`, allow the scopes `api` and `refresh_token`, require PKCE and the client secret, and leave JWT access tokens off. The app must be installed in each customer org before an admin can sign in, so put it in a package. If you set `sign_in_package` on the site to its version ID, an admin whose org lacks the app gets a link to install it.

## Security rules

- The website never receives a Salesforce token. It passes the sign-in code to the worker, which alone can exchange it, because Salesforce also asks for the client secret.
- Only a refresh token is saved, encrypted with `TOKEN_KEY`. When no session and no unfinished install needs it, the worker revokes it at Salesforce and then deletes it. If Salesforce does not answer, the worker tries again each minute until a week after the sign-in, then deletes the token and logs that it was not revoked. The token of your Dev Hub stays until you choose another.
- The worker sends the client secret only to Salesforce's two login sites and to addresses under `my.salesforce.com`. The database refuses any other.
- One network can start 20 sign-ins in 10 minutes and ask the site for 3 new scratch orgs a day. Admins of one org can select **Check again** 20 times in 10 minutes.
- The session cookie is hidden from scripts, and the database holds only its hash. A session ends after 30 minutes without use, and after 8 hours at most. The session of a visitor whose org this site made lasts until that org expires, for 30 days at most.
- Every change that a visitor makes must come from the site's own pages, by the browser's `Origin` header. The admin API needs a token instead, and the database holds only the token's hash.
- An admin needs the Modify All Data permission, and sees only installs in their own org. An admin can share a link that shows an install's steps and error message to anyone, without the org's name or the logs.
- The website starts an install only after recent checks without an error, in the same database statement. The worker runs the checks again itself.
- The website never decides that a step is optional. The worker reads that from the release.
- The release files are checked against their published digests before each run.
- The database allows one unfinished install from the website in each org.
- Each write is saved before it is sent, in a statement that also checks the worker's lease. A worker that lost its lease sends nothing.
