/** What each CumulusCI class reads because it runs a command, a deployment or a data load. */
const command = ['command', 'dir', 'env', 'extra', 'interactive', 'pass_env']
const deployment = [
  'check_only', 'clean_meta_xml', 'collision_check', 'default_path', 'managed', 'namespace_inject', 'namespace_strip', 'namespaced_org', 'path', 'rest_deploy',
  'specified_tests', 'static_resource_path', 'test_level', 'transforms', 'unmanaged',
]
const namespace = ['managed', 'namespace_inject', 'namespaced_org']
const load = [
  'drop_missing_schema', 'enable_rollback', 'ignore_row_errors', 'inject_namespaces', 'org_shape_match_only', 'reset_oids', 'set_recently_viewed', 'start_step', 'update_key',
]
const generate = [
  'continuation_file', 'current_batch_number', 'data_generation_options', 'data_generation_task', 'database_url', 'generate_continuation_file', 'generate_mapping_file',
  'mapping', 'num_processes', 'plugin_options', 'replace_database', 'sql_path', 'strict_mode', 'validate_only', 'working_directory',
]

/**
 * The options that CumulusCI's class for a task reads and the Nimba task may not have. A step that sets one is
 * incomplete. CumulusCI ignores any other option that the Nimba task does not have, so the import leaves it out.
 * The import looks here only after the options of the task itself, so an entry does no harm once the task has it.
 */
export const missingOptions: Record<string, readonly string[]> = {
  'nimba.AddRemoteSiteSettings': namespace,
  'nimba.ConvertFromSourceFormat': command,
  'nimba.ConvertToSourceFormat': command,
  'nimba.CreateConnectedApp': command,
  'nimba.CreatePackage': deployment,
  'nimba.Deploy': deployment,
  'nimba.DeployBundles': deployment,
  'nimba.DeployOmniStudioSiteSettings': namespace,
  'nimba.DeployOrgSettings': deployment,
  'nimba.DescribeMetadataTypes': ['namespace_strip', 'namespace_tokenize', 'path'],
  'nimba.EnsureRecordTypes': ['generate_business_process', 'generate_record_type', 'stage_name'],
  'nimba.GenerateAndLoadFromYaml': [...generate, ...load],
  'nimba.GenerateDataFromYaml': generate,
  'nimba.ListChanges': ['snapshot'],
  'nimba.LoadDataset': load,
  'nimba.LoadSampleData': load,
  'nimba.OrgSalesforceCli': command,
  'nimba.PushToSubscribers': ['csv', 'csv_field_name', 'orgs', 'version_id'],
  'nimba.RetrieveUnpackaged': ['package_xml_content'],
  'nimba.Robot': ['outputdir', 'stderr', 'stdout', 'tagstatexclude', 'variable'],
  'nimba.SalesforceCli': command,
  'nimba.Shell': command,
  'nimba.SnapshotChanges': ['exclude', 'include', 'snapshot', 'types'],
  'nimba.Snowfakery': [...generate, ...load],
  'nimba.UninstallBundles': deployment,
  'nimba.UninstallPackage': deployment,
  'nimba.UninstallPackaged': deployment,
  'nimba.UninstallPackagedIncremental': deployment,
  'nimba.UninstallSource': deployment,
  'nimba.UpdateData': ['inject_namespaces'],
  'nimba.Vlocity': command,
  'nimba.VlocityPackDeploy': command,
  'nimba.VlocityPackExport': command,
}
