# Tasks of your own

A project can hold tasks written in TypeScript. Nimba runs the file as it is, so there is nothing to build or install.

```ts
// tasks/recurring_donations_enabled.ts
import { OrgTask } from 'nimba'

export default class RecurringDonationsEnabled extends OrgTask {
  static override outputs = { enabled: { type: 'boolean' as const, description: 'Whether the setting is on.' } }

  async execute() {
    const [settings] = await this.org.query<{ Enabled__c: boolean }>('SELECT Enabled__c FROM Donation_Settings__c LIMIT 1')
    return { success: true, data: { enabled: settings?.Enabled__c ?? false } }
  }
}
```

```yaml
# nimba.yml
tasks:
  recurring_donations_enabled: { class_path: tasks/recurring_donations_enabled }
```

`nimba task run recurring_donations_enabled --org dev` runs it, and flows use it like any other task.

- `this.org` is the org of the run. `this.org.query` reads, and `this.org.connection` is a jsforce connection for everything else. Nimba still asks before a change to a sandbox or production org.
- `this.options` holds the options from `nimba.yml` and the command line.
- A task that needs no org extends `BaseTask` from `@db-lyon/flowkit`.
- Node runs the file without checking its types. It accepts only TypeScript that it can strip, so no enums or parameter properties.

## Log in to another service

Define a service in `nimba.yml` when a task needs a login that should not be in the repository.

```yaml
services:
  billing:
    description: The billing API
    attributes:
      url: { description: The address of the API, required: true }
      api_key: { required: true, sensitive: true }
```

Each user connects it once. Nimba asks for `api_key` without showing it, and keeps the login in the keychain of the operating system.

```bash
nimba service connect billing -o url=https://billing.example.com
```

In a task, `await this.ctx.service?.('billing')` returns the login as `{ url, api_key }`. A service can have several logins: `nimba service connect billing test` adds one named `test`, and `this.ctx.service?.('billing', 'test')` reads it. `nimba service default` chooses the one that a task gets when it names none.

In CI, set `NIMBA_SERVICE_billing` to a JSON object with the attributes. For a login with a name, set `NIMBA_SERVICE_billing__test`. GitHub needs only `GITHUB_TOKEN`.

A keychain entry holds up to 1,280 characters, so a login with a long private key does not fit. Use the environment variable for one.

## Replace a Python task

`nimba import` lists each task that a CumulusCI project wrote in Python. Many need no code:

- Apex followed by a wait is a flow of `execute_anon` and `custom_settings_value_wait`.
- A program is a `command` task.

Write the rest in TypeScript, then add the task to `nimba.yml` under its old name.
