# Search Salesforce metadata

Before adding a renewal date to a contract, check which package already owns a similar field and what uses it. Run these commands at the root of a trusted Salesforce DX project. Local CLI search needs only `sfdx-project.json` and the source files.

```sh
nimba metadata search "renewal date" --object Contract
nimba metadata impact Contract.Renewal_Date__c --depth 2
```

Replace the example field with a full name from your results. Each match includes its source paths and package name. When a package has no name, Nimba shows its directory.

## Find a component

Search matches all terms across API names, labels, descriptions, types and package names. It splits identifiers such as `RenewalDate` into words and tolerates small spelling mistakes. Use keywords. A search for “expiration” can miss a field described only as “renewal”.

```sh
nimba metadata search renewal --type Flow
nimba metadata search renewal --package Billing --json
```

## Trace references

Impact analysis follows incoming references. If a class reads a field and a second class calls the first, depth one shows the first class. Depth two can also show the caller. Use `--type` and `--package` to identify the starting component. Results can cross package boundaries.

Review the listed files before changing a component. Static analysis can miss dynamic SOQL, runtime references and unsupported metadata. An unqualified field name can match multiple objects. Nimba marks those references as ambiguous.

## Search by meaning

If a keyword search misses related terms, rank local components with an embedding model. Choose a model you have already installed in a trusted local [Ollama](https://docs.ollama.com/api/embed) service. This example uses `embeddinggemma`.

```sh
nimba settings set embeddingModel embeddinggemma
nimba metadata search "when does the agreement expire" --semantic --object Contract
```

The daemon sends the query and component names, labels, descriptions and types to `http://127.0.0.1:11434/api/embed`. Check how your service handles input. Nimba rejects redirects and never downloads a model. Semantic searches exclude org data and cannot use `--org`.

Each search uses one request for the query and one per batch of up to 32 uncached component descriptions. A `maxRequests` limit of one blocks the first search. Narrow the scope with `--object`, `--type` or `--package` to reduce calls. The daemon reuses document vectors in memory. Restart it after replacing a model under the same name. Higher similarity means a closer match. Even the highest score can be a poor match.

## Check package boundaries

Run `nimba metadata cycles` before adding a dependency. Each group lists packages that depend on one another and shows one chain back to the starting package. For example, Billing might declare a dependency on Core while a Core flow reads a Billing field.

* **Declared** comes from a dependency in `sfdx-project.json`.
* **Inferred** comes from a source reference that resolves to a single local component. Review the listed file before moving code.

The check covers local packages. Unresolved external dependencies, ambiguous references and dynamic code can hide cycles.

## Review Git history

```sh
nimba metadata history Contract.Renewal_Date__c --limit 5
```

This lists commits touching the component’s current files, including sidecars. A shared file can contain unrelated changes. History stops at shallow clone boundaries and does not follow renames. Git must be installed and the `scripts` permission must allow external tools.

## Compare visible org fields

```sh
nimba metadata search "renewal date" --object Contract --org uat --json
```

Supply an existing org name, alias or username. Nimba uses your Salesforce CLI authorization to describe that object. The result includes local and visible org fields. An empty `paths` array means the field appeared only in the org response. A null `orgField` means the response omitted the local field. Check access and namespaces before concluding a field is missing. Salesforce describes field types differently from source XML, so compare the definitions before treating a difference as drift.

Org results stay out of the local index. [Salesforce’s hosted Metadata Grounding service](bridge.md#find-existing-metadata) is optional and has separate setup.

## Use an agent or the SDK

In owner mode, ask your agent to use `search_metadata` to find a field and `metadata_impact` to trace its uses. Both tools default to local source. An org comparison requires both `org` and `object`. The agent receives matching names, descriptions and paths. Review the client’s data policy before sharing project metadata.

Use `metadata_history` for recent commits and `metadata_cycles` for package dependencies. Set `semantic` to true on `search_metadata` to use your configured embedding model.

The TypeScript example requires `nimba.yml`. Run `nimba init` first if your project lacks this file.

```ts
import { Project } from 'nimba'

const project = await Project.load()
const result = await project.metadata({ query: 'renewal date', object: 'Contract' })
const impact = await project.metadata({ name: 'Contract.Renewal_Date__c', depth: 2 })
const history = await project.metadata({ history: 'Contract.Renewal_Date__c', limit: 5 })
const cycles = await project.metadata({ cycles: true })
```

Search and impact return up to 10 results by default. Use `--limit` or `limit` to request up to 100. Check `truncated` before relying on a JSON result. MCP can return fewer matches to fit the response size limit.

## Coverage and freshness

The daemon checks package directories on each request, including saved changes outside Git. After a restart it checks file contents against the [saved index](privacy.md#local-metadata) before reusing parsed components. It respects `.forceignore` and skips hidden paths, linked files, credential directories and files that match secret filters.

Coverage includes objects, fields, record types, field sets, validation rules, Apex classes and triggers, flows, Lightning web components, permission sets and groups, profiles, custom permissions, layouts, Lightning pages, tabs, apps, global value sets and custom metadata records.

A scan accepts up to 25,000 supported files, 4 MiB per file and 96 MiB total. If a scan exceeds a limit or encounters malformed supported XML, fix the file or narrow the scan with `.forceignore`. Changes to `.forceignore` also affect Salesforce source operations.
