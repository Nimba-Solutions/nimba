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

With `nimba metadata impact Handler --depth 2`, a test that inserts a record can appear through an insert trigger that calls `Handler`. Nimba shows the operation and source line and flags the path as possible. It skips triggers marked inactive. A possible invocation does not make the trigger a package prerequisite.

## Map dependencies

Use an API name to see what a component uses and what uses it. Select several names to inspect a feature together. A project-relative folder ending in `/` selects every indexed component under it. Use `--type` or `--package` to narrow the starting selection.

```sh
nimba metadata dependencies Contract.Renewal_Date__c --depth 2 --html renewal.html
nimba metadata dependencies RenewalService --direction uses --type ApexClass
```

Open the HTML file locally. Select a connection to inspect its source path and line number. Use **Find component** to change the focus. The map only shows references included in the export. Run the command again to change the depth or direction. The offline file includes component names and paths. Keep it private if your source is private.

The default traces one level in both directions. Choose `uses` for prerequisites or `used-by` for incoming references. Each direction follows its own chain for up to ten levels. A reference can represent object membership, schema, a call, a read, a write, a permission, a UI dependency or a test. Test references show static use. They do not measure coverage.

Nimba parses Apex and inline SOQL, including nested queries. For example, it uses the declared type of a variable to distinguish an Account field from a Contact field with the same name. It follows custom relationships when the project identifies a unique target.

Traversal stops at ambiguous names, recognized dynamic calls and missing targets. Check the cited code and the coverage warnings before removing a component. If Apex parsing fails, Nimba flags the file and scans its text for likely references.

## Check Flow changes

```sh
nimba metadata check-flows
nimba metadata check-flows --since origin/main --fail-on new --json
```

Check for queries and record writes inside loops, missing fault paths, hardcoded record IDs, possible recursive updates and execution without record sharing. Each finding includes the file and line. Nimba shows the element name when it can safely do so. Review the Flow’s entry conditions before changing how it runs.

By default, findings leave the exit code unchanged. Use `--fail-on all` to fail on any finding. With `--since`, Nimba compares each rule and element in the same file at the selected Git revision. Moving an element to another line preserves its status. Renaming a file or element can make a finding appear new.

`--fail-on new` checks every finding, including those beyond the display limit. A missing revision or an unreadable Flow stops the scan. Agents can use `metadata_check_flows` with an optional `since` revision.

Use `--limit 100` to see up to 100 findings. Add `--offset 100` for the next page.

## Find affected tests

```sh
nimba metadata tests RenewalService
nimba metadata changes origin/main
nimba metadata hotspots --type ApexClass
```

`tests` traces callers back to Apex tests and shows the path that connects each test to your selection. A possible match can depend on a trigger firing or on which component a reference resolves to. Test helpers can appear along the path. Only classes with test methods appear as results.

`changes` compares a Git revision with your working tree, including untracked files. It requires Git and permission to run external tools under the `scripts` setting. Use a merge base as the revision if the branch has diverged. Check the warnings for deleted components and files the index could not read. Dynamic references can hide affected tests, so keep your full regression suite in CI.

`hotspots` multiplies the number of transitive callers by the number of transitive prerequisites. Use the highest scores to find components that connect many parts of the project. All three commands accept `--depth` to limit traversal to 1–10 levels and `--limit` to set the result count.

Agents can use `metadata_tests`, `metadata_changes` and `metadata_hotspots`. The SDK accepts `{ tests: ['RenewalService'] }`, `{ base: 'origin/main' }` or `{ hotspots: true }`.

## Compare dependencies with an org

Run this command in a Nimba project with a connected org named `dev`.

```sh
nimba metadata dependencies RenewalService --org dev --plan --html comparison.html
```

Select up to ten Apex classes, triggers, Flows, custom objects, custom fields or Lightning web components. Nimba checks direct references for each component it can identify in the org. The `--depth` option applies only to local traversal. Open **Org comparison** in the map.

For a Flow, Nimba checks the active version. If none is active, it checks the latest version and flags that choice. For example, if you select a field used by both an active Flow and a newer draft, the draft appears under **Inactive Flow versions**.

| Result | What to check |
| --- | --- |
| Both | The source and org agree on the caller and target. See the local lines for each use. |
| Local only | Check for undeployed edits or gaps in Salesforce reporting. |
| Org only | Check for callers outside the checkout or changes made in the org. These references block the proposed extraction until reviewed. |
| Inactive Flow versions | Check the version number before changing a field that a draft or retired Flow uses. |

Salesforce’s [beta dependency query](https://developer.salesforce.com/docs/platform/api-tooling/references/tooling-objects/tooling-metadatacomponentdependency.html) excludes reports. Check the warnings for components Nimba could not match. Neither source can establish that deletion is safe.

With `--org` and `--plan`, Nimba checks prerequisites outside the proposed move when it knows their names and types. If the record schema hides a custom field, Nimba checks the Metadata API too. Under **Destination · not visible**, verify permissions before adding the component. **Destination · unknown** means the listing may be incomplete or Nimba lacks a check for that type. A component can exist in the destination and still require a package dependency.

### Include report references

Export this query as CSV through the Salesforce Bulk API. Keep all eight column headers.

```sql
SELECT MetadataComponentId, MetadataComponentName, MetadataComponentType,
       MetadataComponentNamespace, RefMetadataComponentId, RefMetadataComponentName,
       RefMetadataComponentType, RefMetadataComponentNamespace
FROM MetadataComponentDependency
```

```sh
nimba metadata dependencies Contract.Renewal_Date__c --bulk dependencies.csv
```

Use `--bulk` in place of `--org`. The file provides evidence for the rows it contains. Missing rows tell you nothing about whether a reference exists. For a local selection, you can also pass a source file path to include all components in that file.

## Preview a package extraction

```sh
nimba metadata dependencies RenewalService RenewalJob --plan --html plan.html --manifest package.xml
```

Use new output filenames. Nimba reads `sourceApiVersion` from `sfdx-project.json` for the draft manifest. It leaves source files and orgs unchanged. The plan follows all levels, so omit `--depth` and `--direction`.

Open **Extraction plan** in the map. **Move** includes your selection and its private prerequisites in the selected packages. **Keep shared** identifies prerequisites that other components still need. Check dependencies in other packages, then review affected consumers, permissions and UI separately.

For example, a renewal job and its helper can move together. A billing service used by another feature may need to stay shared. A permission set that grants access to the job needs review even if it stays in place.

The draft manifest lists the proposed move even when blockers remain. Resolve ambiguous references, inspect dynamic calls and check proposed package cycles before using it. Verify the result in a fresh scratch org. Static analysis alone cannot establish deployability.

Use `--json` for the complete report. Node IDs apply only within that report. Reports larger than 6 MiB require a smaller selection.

### Validate the proposed move

Create a fresh scratch org with the prerequisites the package will have at install time. Include relevant tests in your selection.

```sh
nimba task run validate_extraction --org dev -o components=RenewalService,RenewalServiceTest
```

Nimba rebuilds the plan from current source, stages the files under **Move** and checks the converted manifest against that selection. It rejects incomplete files and Lightning web component bundles. Salesforce validates the deployment and runs all local Apex tests without saving changes. The task returns the validation ID and component count.

Review plan warnings separately. A successful check covers only this org and this selection. Package version creation and installation require separate tests.

## Search by meaning

Use `--semantic` for questions in everyday language. Nimba combines embedding similarity with matches on identifiers, labels, help text, descriptions, object names and package names. Choose a model already installed in a trusted local [Ollama](https://docs.ollama.com/api/embed) service. This example uses `embeddinggemma`.

```sh
nimba settings set embeddingModel embeddinggemma
nimba metadata search "when does the agreement expire" --semantic --object Contract
```

When similar fields appear on several objects, use `--object` to restrict results to the one you mean. Use `--package` to search a single package. In JSON, `rankScore` determines the result order and `similarity` is the raw cosine similarity. Neither score is a probability.

The daemon checks the installed model at `http://127.0.0.1:11434/api/tags`. It sends your query and selected local metadata to `/api/embed`, including field help text, package names and object labels. Check how your service handles input. Nimba rejects redirects and never downloads a model. Semantic searches exclude org data and cannot use `--org`.

### First search and restarts

On a large project, the first search can take minutes. Progress counts distinct component descriptions. The first embedding request allows up to three minutes for model startup. Later batches allow one minute each. If a client times out, retry the same search from the CLI. Completed batches can be reused.

Each search uses one model request for the query and one per batch of up to 32 uncached descriptions. A `maxRequests` limit of one blocks the first search. After a restart the daemon can reuse [saved vectors](privacy.md#local-metadata). Changes to a description or the installed model’s digest invalidate its match. Use `ollama list` to check your model name and `ollama serve` if the local service is stopped.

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

In owner mode, Nimba instructs MCP clients to check local metadata before editing Salesforce source. The client decides whether to call `search_metadata`. For local components among the first three results, `uses` lists direct dependencies and `usedBy` lists components that reference them. Each direction includes a total and up to three examples with source paths. An ambiguous name can match several components. Check the cited file before acting on it.

Use `metadata_impact` for deeper checks before renaming or deleting a component. To compare fields with `search_metadata`, supply both `org` and `object`. Review your client’s data policy before sharing names, descriptions and paths.

Set `context: false` to omit references from MCP search. In the CLI, request them with `nimba metadata search Contract.Renewal_Date__c --context`. A question mark flags an ambiguous reference. Add `--json` for reference paths. In the SDK, pass `context: true`.

Use `metadata_history` for recent commits and `metadata_cycles` for package dependencies. Set `semantic` to true on `search_metadata` to use your configured embedding model.

Use `metadata_dependencies` with `components` in MCP owner mode. Set `plan` to true to preview extraction. Set `org` to a connected org name to compare direct references. Large MCP responses return a summary marked `truncated`. Use the CLI or SDK for the full graph.

The TypeScript example requires `nimba.yml`. Run `nimba init` first if your project lacks this file.

```ts
import { Project } from 'nimba'

const project = await Project.load()
const result = await project.metadata({ query: 'renewal date', object: 'Contract' })
const impact = await project.metadata({ name: 'Contract.Renewal_Date__c', depth: 2 })
const history = await project.metadata({ history: 'Contract.Renewal_Date__c', limit: 5 })
const cycles = await project.metadata({ cycles: true })
const preview = await project.metadata({ components: ['RenewalService'], plan: true })
```

Search and impact return up to 10 results by default. Use `--limit` or `limit` to request up to 100. Check `truncated` before relying on a JSON result. MCP can return fewer matches to fit the response size limit.

## Benchmark search quality

From a Nimba source checkout, run `npm run benchmark:metadata` for the offline regression test. It uses a simulated embedding service. For the same 15 questions against the configured local model, run `npm run benchmark:metadata:ollama`. Both use synthetic Salesforce fields across three packages.

The report shows the fraction of questions with the expected field first or in the top three. Mean reciprocal rank (`mrr10`) gives a first result one point, a second result half a point and results outside the top ten zero. The report lists questions that missed first place.

For checks against your own source, run `npm run build` and then `npm run benchmark:dependencies -- path/to/checks.json`. The file contains an array of cases. Project paths are relative to that file. Keep examples from private projects outside the repository.

```json
[{
  "project": "./billing",
  "component": "RenewalService",
  "type": "ApexClass",
  "move": ["RenewalService"],
  "exclude": ["Contract"],
  "evidence": [
    { "reference": "Contract.Renewal_Date__c", "kind": "reads", "line": 12, "resolution": "resolved" }
  ]
}]
```

The check fails if an expected reference is missing, a required component is absent from the proposed move or an excluded one is present. Update line numbers after reviewing source changes.

Run `npm run benchmark:source-links -- path/to/project` to measure precision and recall against a separate reader. It checks list view columns and filters, permission fields and Visualforce controllers. It scores the references and their resolved targets separately. The scores apply only to the categories and files in the sample.

To compare class dependencies against a separate analysis of the same checkout, run `npm run benchmark:class-graph -- path/to/project path/to/report.json`. Supply the JSON output of the Apex language server’s Batch `dependency-report` command. Nimba compares direct links between unnamespaced classes present in both graphs. Review excluded counts before interpreting agreement. The command fails on differences or an empty comparison.

## Coverage and freshness

The daemon checks package directories on each request, including saved changes outside Git. After a restart it checks file contents against the [saved index](privacy.md#local-metadata) before reusing parsed components. It respects `.forceignore` and skips hidden paths, linked files, credential directories and files that match secret filters.

Nimba indexes objects, fields, record types, field sets, validation rules, Apex classes and triggers, flows, Lightning web components, permission sets and groups, profiles, custom permissions, layouts, Lightning pages, tabs, apps, global value sets and custom metadata records. It also traces references in Visualforce pages and components, list views, reports, report types, dashboards, workflows, quick actions and custom buttons. Nimba traces Flow launches from relative Flow URLs, Lightning pages and Lightning web components. It flags dynamic Flow names in Lightning templates. Check the coverage summary for unsupported metadata files.

A scan accepts up to 25,000 supported files, 4 MiB per file and 96 MiB total. If a scan exceeds a limit or encounters malformed supported XML, fix the file or narrow the scan with `.forceignore`. Changes to `.forceignore` also affect Salesforce source operations.
