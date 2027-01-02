# What works

Nimba has a task for every CumulusCI task except `metadeploy_publish`, which `nimba publisher` replaces, and all of CumulusCI's standard flows. "Scratch org" below means that the feature has run in a real one. "Works" means that it has run for real, in the setting that the row names, if any. "Tested locally" means that it has run only against stand-ins for Salesforce, GitHub or another tool.

## Projects

| Feature | State |
|---|---|
| Start a project with `nimba project init`, and deploy it | Scratch org, in both source formats |
| Set up an existing Salesforce DX project with `nimba project import` | Tested locally |
| [Import a CumulusCI project](#cumulusci-projects) | See below |
| Run [a project's own TypeScript tasks](project-tasks.md) | Scratch org |
| Use tasks and flows from another repository | Works with public GitHub repositories |
| `when` conditions, and tasks that check an org | Scratch org for the common ones. The rest are tested locally |
| Run tasks and flows from an AI agent with `nimba mcp` | Queries: scratch org. Changes: tested locally |
| [Share project execution across clients](daemon.md), recover job status and deduplicate turns | Tested locally |
| [Dependency maps and extraction previews](metadata.md#map-dependencies) | Compared local source with a scratch org. Nimba identified a caller unique to each side. A second scratch org validated two Apex classes and a custom field and passed one local Apex test. A third org returned separate references from an active Flow and a newer draft. |
| [Metadata search and impact](metadata.md) | Tested on Salesforce DX projects with a local Ollama embedding model. Field comparison verified in a scratch org. |
| [Salesforce actions](bridge.md) and [remote CI](remote.md) | Tested with simulated orgs |
| [Metadata Grounding](bridge.md#find-existing-metadata) | Tested against a local MCP server. Live Salesforce verification is pending. |
| [Project plugins](plugins.md) | Tested locally with a simulated org |
| [Run tasks and flows in the background](daemon.md), reconnect and retry a deployment | Tested locally |
| Services of a project's own, with several logins | Tested locally |

## Orgs

| Feature | State |
|---|---|
| Create, name, reuse, list and delete scratch orgs, with a setup flow | Works with a real Dev Hub |
| Scratch orgs with a namespace, or on the preview or previous release | Tested locally |
| Remove expired scratch orgs with `nimba org prune` | Tested locally |
| Use an org that the Salesforce CLI has logged in to | Works |
| Log in with `nimba org connect`, which opens the Salesforce CLI's login | Tested locally. Nobody has tried the browser step |
| Ask before changing a sandbox or production org | Works with a production org. Not tried with a sandbox |

## Metadata

| Feature | State |
|---|---|
| Deploy source and metadata format, with namespace tokens, transforms, bundles, static resources and deletions | Scratch org |
| Deploy through the REST API, and skip what the org already has | Scratch org. Not tried with a package over 39 MB |
| Deploy to production with specified tests | Works |
| Retrieve changes, packages, profiles and unpackaged metadata | Scratch org |
| Change layouts, picklists, permissions, profiles, sharing, objects, flows and org settings | Scratch org |
| Add standard value set entries | Tested locally |
| Create record types with `ensure_record_types` | Salesforce accepted a dry run |
| Create connected apps | Salesforce refuses new ones in new scratch orgs |
| Run Apex, Apex tests and test suites, with coverage rules | Scratch org. The coverage rules are tested locally |
| [Verify an Apex repair and resume a failed flow](recover.md#resume-a-local-run) | Three scratch orgs with a simulated model response |
| Assign permission sets, permission set groups and permission set licenses | Permission sets: scratch org. The others are tested locally |
| Create sites, upload files and photos, and change custom settings | Scratch org |

## Data

| Feature | State |
|---|---|
| Load, extract, capture, update and delete records, through REST and the Bulk API | Scratch org |
| Continue past refused rows, undo a failed load, or start at a later step | Scratch org |
| Make records with Snowfakery | Scratch org, with Snowfakery installed |
| Person accounts, and datasets with a namespace | Tested locally |

## Packages and GitHub

| Feature | State |
|---|---|
| Install packages and the dependencies of a project | Scratch org. An installation key is tested locally |
| Uninstall packages | Second-generation: scratch org. First-generation: tested locally |
| Build unlocked packages from the source of a dependency | Tested locally |
| Choose dependency versions with a project's own strategies and pins, or from an `sfdx-project.json` | Tested locally |
| Build and promote unlocked and managed second-generation packages | Works with a real Dev Hub |
| Upload first-generation packages | Tested locally |
| Keep a GitHub token in the keychain with `nimba service` | Tested on Windows, without connecting with a real token |
| Release on GitHub, with notes, comments on issues and merges into feature branches | Works with a private repository |
| Schedule push upgrades | Tested locally. A real one reaches customers |
| Write a data dictionary of a project's objects and fields with `generate_data_dictionary` | Tested locally |

## Other tools

| Feature | State |
|---|---|
| Robot Framework, also in several processes | Scratch org, with robot and pabot installed |
| Robot Framework tests that import CumulusCI's keywords, such as NPSP's | Not supported. The keywords need CumulusCI |
| Marketing Cloud, OmniStudio and Vlocity | Tested locally |
| Salesforce CLI commands with `dx` | Scratch org |

## Nimba Publisher

| Feature | State |
|---|---|
| Publish a flow, also from another repository, and install it from the command line | Scratch org |
| Continue after a crash or a failure, retry, ignore failures and run hooks | Scratch org |
| Allow one install at a time in an org | Scratch org |
| Checks that stop, warn, skip, hide or make a step optional | Tested locally. Checks that stop an install have run in a scratch org |
| [The website](publisher.md): sign-in, checks, installs, cancelling, sharing and step logs | Scratch org |
| [Limit who can install](running-publisher.md#limit-who-can-install), and manage the website through [the admin API](running-publisher.md#use-the-admin-api) | Tested locally |
| Create an org for a visitor, and install into it | Works with a real Dev Hub |
| Sign in to a production org | Not tried |
| Test the latest releases in new scratch orgs with `nimba-publisher test-releases`, and show how long an install usually takes | Tested locally |
| Run the website with Docker | The site, the worker and the database run, and `add-release` works. Nobody has signed in to it |

The website is in English only. Before an admin can sign in, their org needs [the package with your External Client App](running-publisher.md#prepare-salesforce).

## CumulusCI projects

These public projects import, and their flows load:

| Project | Flows and plans that do not convert | `dev_org` in a scratch org |
|---|---|---|
| NPSP | The plan `rd2`, which calls NPSP's own Python. The flow `test_data_dev_org_managed`, which names a task that NPSP does not define | Works, in 14 to 24 minutes |
| EDA | The plan `ra_einstein_template`, which calls EDA's own Python | Works, in 21 minutes |
| PMM | None | Works, in 8 minutes |
| Volunteers for Salesforce | None | Works, in 4 minutes |
| Outbound Funds Module | None | Not tried |
| CumulusCI-Test | 12 flows that use its own Python, or a task that always fails | Not tried |

The import lists what it leaves out. Python tasks have to be [written in TypeScript](project-tasks.md), and release note parsers written in Python are replaced by the standard sections.
