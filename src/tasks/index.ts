import type { TaskConstructor } from '@db-lyon/flowkit'
import { ActivateFlow, EnablePrediction } from './activate.js'
import { AddRemoteSiteSettings } from './add-remote-site-settings.js'
import { AssignPermissionSetGroups, AssignPermissionSetLicenses, AssignPermissionSets } from './assign-permissions.js'
import { CaptureSampleData } from './capture-sample-data.js'
import {
  CheckComponents,
  CheckDatasetLoad,
  CheckMyDomainActive,
  CheckSettingsValue,
  CheckSObjectsAvailable,
  CheckSObjectPermissions,
  CheckOrgWideDefaults,
  GetRecordTypes,
  GetAvailableLicenses,
  GetAssignableLicenses,
  GetAvailablePermissionSetLicenses,
  GetAssignedPermissionSetLicenses,
  GetAvailablePermissionSets,
  GetAssignablePermissionSets,
  GetAssignedPermissionSets,
  GetInstalledPackages,
} from './checks.js'
import { ConvertFromSourceFormat, ConvertToSourceFormat } from './convert-source.js'
import { CreateBlankProfile, CreatePermissionSet } from './create-access.js'
import { CreateCommunity, CreateNetworkMemberGroups, ListCommunities, ListCommunityTemplates, PublishCommunity } from './communities.js'
import { CompositeApi } from './composite-request.js'
import { CreateConnectedApp } from './connected-app.js'
import { CloneTag } from './clone-tag.js'
import { CopySubtree } from './copy-subtree.js'
import { CreatePackage } from './create-package.js'
import { CreateRelease } from './create-release.js'
import { DeleteData } from './delete-data.js'
import { Deploy, DeployBundles } from './deploy.js'
import { ValidateExtraction } from './validate-extraction.js'
import { DeployOrgSettings } from './deploy-org-settings.js'
import { AddIPRanges, AddPermissionSetPermissions, ProfileGrantAllAccess, SetOrgWideDefaults } from './edit-access.js'
import { SetDuplicateRuleStatus } from './edit-duplicate-rules.js'
import { UpdateMetadataFirstChildText } from './edit-first-child-text.js'
import { AddFieldsToPageLayout, AddRecordPlatformActionListItem, AddRelatedLists } from './edit-layouts.js'
import { AddFieldsToFieldSet, SetFieldHelpText, SetObjectSettings } from './edit-objects.js'
import { AddPicklistEntries, AddValueSetEntries } from './edit-picklists.js'
import { EnsureRecordTypes } from './ensure-record-types.js'
import { ExtractDataset } from './extract-dataset.js'
import { LogLine, Sleep } from './flow-utilities.js'
import { GenerateDataDictionary } from './generate-data-dictionary.js'
import { GenerateDataFromYaml } from './generate-data-from-yaml.js'
import { GenerateDatasetMapping } from './generate-dataset-mapping.js'
import { GatherReleaseNotes, PullRequests, ReleaseReport } from './github-reports.js'
import { InsertRecord } from './insert-record.js'
import { InstallPackage } from './install-package.js'
import { LoadCustomSettings } from './load-custom-settings.js'
import { LoadDataset } from './load-dataset.js'
import { LoadSampleData } from './load-sample-data.js'
import { CreateMarketingCloudUser, CreateSubscriberAttribute, DeployMarketingCloudPackage, MarketingCloudUserInfo, UpdateMarketingCloudUserRole } from './marketing-cloud.js'
import { MergeBranch } from './merge-branch.js'
import { UpdateMetaXmlApiVersion, UpdateMetaXmlDependencies } from './meta-xml.js'
import {
  DescribeMetadataTypes, ListMetadataTypes, ListUntrackedComponents, ListUntrackedTypes, RetrieveUntrackedComponents,
} from './metadata-types.js'
import { NotImported } from './not-imported.js'
import { ListFiles, RetrieveFiles, UploadFiles, UploadProfilePhoto } from './org-files.js'
import { PackageDataFromCommitStatus } from './package-data.js'
import { CreatePackageVersion, PromotePackageVersion } from './package-version.js'
import { RemoveUnwantedComponents, UpdatePackageXml } from './package-xml.js'
import { ParentPullRequestNotes } from './parent-pull-request-notes.js'
import { PassOptionAsResult, PassOptionAsReturnValue } from './pass-option.js'
import { PushToOrgs, PushToSubscribers, ReportPushFailures } from './push-upgrade.js'
import {
  CopyFile, CreateManagedSrc, CreateUnmanagedEESrc, Delete, DownloadZip, FindReplace, FindReplaceRegex, RevertManagedSrc, RevertUnmanagedEESrc,
} from './project-files.js'
import { Query } from './query.js'
import { ReleaseNotes } from './release-notes.js'
import { RemoveElementsXPath } from './remove-elements.js'
import { RetrievePackaged, RetrieveReportsAndDashboards, RetrieveUnpackaged } from './retrieve.js'
import { RetrieveProfile } from './retrieve-profile.js'
import { RetrieveTasks } from './retrieve-tasks.js'
import { Robot, RobotLibDoc, RobotTestDoc } from './robot.js'
import { RunApex } from './run-apex.js'
import { RunTests } from './run-tests.js'
import { OrgSalesforceCli, SalesforceCli } from './salesforce-cli.js'
import { Shell } from './shell.js'
import { GenerateAndLoadFromYaml, Snowfakery } from './snowfakery.js'
import { ListChanges, RetrieveChanges, SnapshotChanges } from './source-changes.js'
import { SetTDTMHandlerStatus } from './trigger-handlers.js'
import { UninstallBundles, UninstallPackage } from './uninstall-bundles.js'
import { UninstallPackaged, UninstallPackagedIncremental, UninstallSource } from './uninstall-metadata.js'
import { UpdateData } from './update-data.js'
import { UpdateDependencies } from './update-dependencies.js'
import { UploadPackage } from './upload-package.js'
import { DeployOmniStudioSiteSettings, Vlocity, VlocityPackDeploy, VlocityPackExport } from './vlocity.js'
import { BatchApexWait, CustomSettingValueWait } from './wait.js'

/** The class path each built-in task has in nimba.yml. */
export const builtInTasks = {
  'nimba.ActivateFlow': ActivateFlow,
  'nimba.AddFieldsToFieldSet': AddFieldsToFieldSet,
  'nimba.AddFieldsToPageLayout': AddFieldsToPageLayout,
  'nimba.AddIPRanges': AddIPRanges,
  'nimba.AddPermissionSetPermissions': AddPermissionSetPermissions,
  'nimba.AddPicklistEntries': AddPicklistEntries,
  'nimba.AddRecordPlatformActionListItem': AddRecordPlatformActionListItem,
  'nimba.AddRelatedLists': AddRelatedLists,
  'nimba.AddRemoteSiteSettings': AddRemoteSiteSettings,
  'nimba.AddValueSetEntries': AddValueSetEntries,
  'nimba.AssignPermissionSetGroups': AssignPermissionSetGroups,
  'nimba.AssignPermissionSetLicenses': AssignPermissionSetLicenses,
  'nimba.AssignPermissionSets': AssignPermissionSets,
  'nimba.BatchApexWait': BatchApexWait,
  'nimba.CaptureSampleData': CaptureSampleData,
  'nimba.CheckComponents': CheckComponents,
  'nimba.CheckDatasetLoad': CheckDatasetLoad,
  'nimba.CheckMyDomainActive': CheckMyDomainActive,
  'nimba.CheckSettingsValue': CheckSettingsValue,
  'nimba.CheckSObjectsAvailable': CheckSObjectsAvailable,
  'nimba.CheckSObjectPermissions': CheckSObjectPermissions,
  'nimba.CheckOrgWideDefaults': CheckOrgWideDefaults,
  'nimba.GetRecordTypes': GetRecordTypes,
  'nimba.GetAvailableLicenses': GetAvailableLicenses,
  'nimba.GetAssignableLicenses': GetAssignableLicenses,
  'nimba.GetAvailablePermissionSetLicenses': GetAvailablePermissionSetLicenses,
  'nimba.GetAssignedPermissionSetLicenses': GetAssignedPermissionSetLicenses,
  'nimba.GetAvailablePermissionSets': GetAvailablePermissionSets,
  'nimba.GetAssignablePermissionSets': GetAssignablePermissionSets,
  'nimba.GetAssignedPermissionSets': GetAssignedPermissionSets,
  'nimba.ConvertFromSourceFormat': ConvertFromSourceFormat,
  'nimba.ConvertToSourceFormat': ConvertToSourceFormat,
  'nimba.CopyFile': CopyFile,
  'nimba.CreateBlankProfile': CreateBlankProfile,
  'nimba.GetInstalledPackages': GetInstalledPackages,
  'nimba.CompositeApi': CompositeApi,
  'nimba.CreateCommunity': CreateCommunity,
  'nimba.CreateConnectedApp': CreateConnectedApp,
  'nimba.CloneTag': CloneTag,
  'nimba.CopySubtree': CopySubtree,
  'nimba.CreateManagedSrc': CreateManagedSrc,
  'nimba.CreateMarketingCloudUser': CreateMarketingCloudUser,
  'nimba.CreatePackage': CreatePackage,
  'nimba.CreateNetworkMemberGroups': CreateNetworkMemberGroups,
  'nimba.CreatePackageVersion': CreatePackageVersion,
  'nimba.CreatePermissionSet': CreatePermissionSet,
  'nimba.CreateRelease': CreateRelease,
  'nimba.CreateSubscriberAttribute': CreateSubscriberAttribute,
  'nimba.CreateUnmanagedEESrc': CreateUnmanagedEESrc,
  'nimba.CustomSettingValueWait': CustomSettingValueWait,
  'nimba.Delete': Delete,
  'nimba.DeleteData': DeleteData,
  'nimba.Deploy': Deploy,
  'nimba.DeployBundles': DeployBundles,
  'nimba.ValidateExtraction': ValidateExtraction,
  'nimba.DescribeMetadataTypes': DescribeMetadataTypes,
  'nimba.DeployOrgSettings': DeployOrgSettings,
  'nimba.DeployMarketingCloudPackage': DeployMarketingCloudPackage,
  'nimba.DeployOmniStudioSiteSettings': DeployOmniStudioSiteSettings,
  'nimba.DownloadZip': DownloadZip,
  'nimba.EnablePrediction': EnablePrediction,
  'nimba.EnsureRecordTypes': EnsureRecordTypes,
  'nimba.ExtractDataset': ExtractDataset,
  'nimba.FindReplace': FindReplace,
  'nimba.GatherReleaseNotes': GatherReleaseNotes,
  'nimba.FindReplaceRegex': FindReplaceRegex,
  'nimba.GenerateAndLoadFromYaml': GenerateAndLoadFromYaml,
  'nimba.GenerateDataDictionary': GenerateDataDictionary,
  'nimba.GenerateDataFromYaml': GenerateDataFromYaml,
  'nimba.GenerateDatasetMapping': GenerateDatasetMapping,
  'nimba.InsertRecord': InsertRecord,
  'nimba.InstallPackage': InstallPackage,
  'nimba.ListChanges': ListChanges,
  'nimba.ListCommunities': ListCommunities,
  'nimba.ListCommunityTemplates': ListCommunityTemplates,
  'nimba.ListFiles': ListFiles,
  'nimba.LoadCustomSettings': LoadCustomSettings,
  'nimba.ListMetadataTypes': ListMetadataTypes,
  'nimba.ListUntrackedComponents': ListUntrackedComponents,
  'nimba.ListUntrackedTypes': ListUntrackedTypes,
  'nimba.LoadDataset': LoadDataset,
  'nimba.LoadSampleData': LoadSampleData,
  'nimba.LogLine': LogLine,
  'nimba.MarketingCloudUserInfo': MarketingCloudUserInfo,
  'nimba.MergeBranch': MergeBranch,
  'nimba.NotImported': NotImported,
  'nimba.OrgSalesforceCli': OrgSalesforceCli,
  'nimba.PackageDataFromCommitStatus': PackageDataFromCommitStatus,
  'nimba.ParentPullRequestNotes': ParentPullRequestNotes,
  'nimba.PassOptionAsResult': PassOptionAsResult,
  'nimba.PassOptionAsReturnValue': PassOptionAsReturnValue,
  'nimba.ProfileGrantAllAccess': ProfileGrantAllAccess,
  'nimba.PromotePackageVersion': PromotePackageVersion,
  'nimba.PublishCommunity': PublishCommunity,
  'nimba.PullRequests': PullRequests,
  'nimba.PushToOrgs': PushToOrgs,
  'nimba.PushToSubscribers': PushToSubscribers,
  'nimba.Query': Query,
  'nimba.ReleaseNotes': ReleaseNotes,
  'nimba.ReleaseReport': ReleaseReport,
  'nimba.RemoveElementsXPath': RemoveElementsXPath,
  'nimba.ReportPushFailures': ReportPushFailures,
  'nimba.RemoveUnwantedComponents': RemoveUnwantedComponents,
  'nimba.RetrieveChanges': RetrieveChanges,
  'nimba.RetrievePackaged': RetrievePackaged,
  'nimba.RetrieveReportsAndDashboards': RetrieveReportsAndDashboards,
  'nimba.RetrieveUnpackaged': RetrieveUnpackaged,
  'nimba.RetrieveUntrackedComponents': RetrieveUntrackedComponents,
  'nimba.RetrieveProfile': RetrieveProfile,
  'nimba.RetrieveFiles': RetrieveFiles,
  'nimba.RetrieveTasks': RetrieveTasks,
  'nimba.RevertManagedSrc': RevertManagedSrc,
  'nimba.RevertUnmanagedEESrc': RevertUnmanagedEESrc,
  'nimba.Robot': Robot,
  'nimba.RobotLibDoc': RobotLibDoc,
  'nimba.RobotTestDoc': RobotTestDoc,
  'nimba.RunApex': RunApex,
  'nimba.RunTests': RunTests,
  'nimba.SalesforceCli': SalesforceCli,
  'nimba.SetDuplicateRuleStatus': SetDuplicateRuleStatus,
  'nimba.SetFieldHelpText': SetFieldHelpText,
  'nimba.SetObjectSettings': SetObjectSettings,
  'nimba.SetOrgWideDefaults': SetOrgWideDefaults,
  'nimba.SetTDTMHandlerStatus': SetTDTMHandlerStatus,
  'nimba.Shell': Shell,
  'nimba.Sleep': Sleep,
  'nimba.SnapshotChanges': SnapshotChanges,
  'nimba.Snowfakery': Snowfakery,
  'nimba.UninstallBundles': UninstallBundles,
  'nimba.UninstallPackage': UninstallPackage,
  'nimba.UninstallPackaged': UninstallPackaged,
  'nimba.UninstallPackagedIncremental': UninstallPackagedIncremental,
  'nimba.UninstallSource': UninstallSource,
  'nimba.UpdateData': UpdateData,
  'nimba.UpdateDependencies': UpdateDependencies,
  'nimba.UpdateMetaXmlApiVersion': UpdateMetaXmlApiVersion,
  'nimba.UpdateMetaXmlDependencies': UpdateMetaXmlDependencies,
  'nimba.UpdateMetadataFirstChildText': UpdateMetadataFirstChildText,
  'nimba.UpdateMarketingCloudUserRole': UpdateMarketingCloudUserRole,
  'nimba.UpdatePackageXml': UpdatePackageXml,
  'nimba.UploadFiles': UploadFiles,
  'nimba.UploadPackage': UploadPackage,
  'nimba.UploadProfilePhoto': UploadProfilePhoto,
  'nimba.Vlocity': Vlocity,
  'nimba.VlocityPackDeploy': VlocityPackDeploy,
  'nimba.VlocityPackExport': VlocityPackExport,
} as unknown as Record<string, TaskConstructor>
