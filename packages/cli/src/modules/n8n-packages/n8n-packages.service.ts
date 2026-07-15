import { Service } from '@n8n/di';
import { InstanceSettings } from 'n8n-core';
import type { Readable } from 'node:stream';

import { N8N_VERSION } from '@/constants';
import { EventService } from '@/events/event.service';

import { N8nPackageParser } from './engine/n8n-package-parser';
import { ProjectPackageImporter } from './engine/project-package-importer';
import { WorkflowPackageImporter } from './engine/workflow-package-importer';
import { CredentialExporter } from './entities/credential/credential.exporter';
import { DataTableExporter } from './entities/data-table/data-table.exporter';
import { FolderExporter } from './entities/folder/folder.exporter';
import { PackageExportBlockedError } from './entities/package-export.errors';
import { ProjectExporter } from './entities/project/project.exporter';
import { mergeRequirements } from './entities/requirements.types';
import { PackageWorkflowRequirementValidator } from './entities/workflow/package-workflow-requirement.validator';
import { StaticWorkflowDependencyExporter } from './entities/workflow/static-workflow-dependency.exporter';
import { StaticWorkflowDependencyResolver } from './entities/workflow/static-workflow-dependency-resolver';
import type { ExportedWorkflowDependencySeed } from './entities/workflow/static-workflow-dependency-resolver';
import { WorkflowExporter } from './entities/workflow/workflow.exporter';
import { PackageExportBlockedError } from './entities/package-export.errors';
import { TarPackageReader } from './io/tar/tar-package-reader';
import { TarPackageWriter } from './io/tar/tar-package-writer';
import { PackageImportConfig } from './n8n-packages.config';
import {
	MissingWorkflowDependencyPolicy,
	type ExportPackageRequest,
	type ImportPackageRequest,
	type ImportResult,
} from './n8n-packages.types';
import { FORMAT_VERSION } from './spec/constants';
import {
	type ManifestEntry,
	type PackageManifest,
	packageManifestSchema,
} from './spec/manifest.schema';
import type { PackageRequirements } from './spec/requirements.schema';

@Service()
export class N8nPackagesService {
	constructor(
		private readonly projectExporter: ProjectExporter,
		private readonly workflowExporter: WorkflowExporter,
		private readonly folderExporter: FolderExporter,
		private readonly credentialExporter: CredentialExporter,
		private readonly dataTableExporter: DataTableExporter,
		private readonly instanceSettings: InstanceSettings,
		private readonly packageParser: N8nPackageParser,
		private readonly packageImportConfig: PackageImportConfig,
		private readonly projectPackageImporter: ProjectPackageImporter,
		private readonly workflowPackageImporter: WorkflowPackageImporter,
		private readonly eventService: EventService,
		private readonly workflowRequirementValidator: PackageWorkflowRequirementValidator,
		private readonly staticWorkflowDependencyResolver: StaticWorkflowDependencyResolver,
		private readonly staticWorkflowDependencyExporter: StaticWorkflowDependencyExporter,
	) {}

	async exportPackage(request: ExportPackageRequest): Promise<Readable> {
		// TODO: remove this once the other options are implemented
		const missingWorkflowDependencyPolicy =
			request.missingWorkflowDependencyPolicy ?? MissingWorkflowDependencyPolicy.Fail;

		if (missingWorkflowDependencyPolicy !== MissingWorkflowDependencyPolicy.Fail) {
			throw new PackageExportBlockedError(
				`missingWorkflowDependencyPolicy="${missingWorkflowDependencyPolicy}" is not supported yet. Only "fail" is currently supported.`,
			);
		}

		const writer = new TarPackageWriter();
		const workflowIds = request.workflowIds ?? [];
		const folderIds = request.folderIds ?? [];
		const projectIds = request.projectIds ?? [];

		const folderExportResult =
			folderIds.length > 0
				? await this.folderExporter.export({
						user: request.user,
						folderIds,
						writer,
					})
				: undefined;

		const workflowsForExport = this.filterWorkflowsAlreadyInFolders(
			folderExportResult?.workflowEntries,
			workflowIds,
		);

		const workflowExportResult =
			workflowsForExport.length > 0
				? await this.workflowExporter.export({
						user: request.user,
						workflowIds: workflowsForExport,
						writer,
					})
				: undefined;

		const projectExportResult =
			projectIds.length > 0
				? await this.projectExporter.export({
						user: request.user,
						projectIds,
						writer,
					})
				: undefined;

		const allFoldersBeforeAutoAdd = [
			...(folderExportResult?.entries ?? []),
			...(projectExportResult?.folderEntries ?? []),
		];
		const allProjectsBeforeAutoAdd = [...(projectExportResult?.entries ?? [])];
		const allWorkflowsBeforeAutoAdd = [
			...(workflowExportResult?.entries ?? []),
			...(folderExportResult?.workflowEntries ?? []),
			...(projectExportResult?.workflowEntries ?? []),
		];

		const dependencyPolicy = request.missingWorkflowDependencyPolicy ?? 'fail';
		if (dependencyPolicy === 'reference-only') {
			throw new PackageExportBlockedError(
				'Reference-only static sub-workflow dependencies are not supported. Export aborted.',
			);
		}

		const autoAddExportResult =
			dependencyPolicy === 'include-in-package'
				? this.staticWorkflowDependencyExporter.export({
						writer,
						dependencies: (
							await this.staticWorkflowDependencyResolver.resolve({
								user: request.user,
								seeds: this.buildWorkflowDependencySeeds({
									topLevelWorkflows: workflowExportResult?.entries ?? [],
									folderWorkflows: folderExportResult?.workflowEntries ?? [],
									projectWorkflows: projectExportResult?.workflowEntries ?? [],
								}),
							})
						).autoAddedWorkflows,
						existingWorkflowEntries: allWorkflowsBeforeAutoAdd,
						existingFolderEntries: allFoldersBeforeAutoAdd,
						existingProjectEntries: allProjectsBeforeAutoAdd,
						projectTargetsById: projectExportResult?.projectTargetsById,
					})
				: undefined;

		const requirements = mergeRequirements(
			workflowExportResult?.requirements,
			folderExportResult?.requirements,
			projectExportResult?.requirements,
			autoAddExportResult?.requirements,
		);

		const allFolders = this.dedupeManifestEntries([
			...allFoldersBeforeAutoAdd,
			...(autoAddExportResult?.folderEntries ?? []),
		]);
		const allProjects = this.dedupeManifestEntries([
			...allProjectsBeforeAutoAdd,
			...(autoAddExportResult?.projectEntries ?? []),
		]);

		const allWorkflowsInPackage = this.dedupeManifestEntries([
			...allWorkflowsBeforeAutoAdd,
			...(autoAddExportResult?.workflowEntries ?? []),
		]);

		await this.workflowRequirementValidator.validateStaticSubWorkflowsIncluded(
			request.user,
			new Set(allWorkflowsInPackage.map(({ id }) => id)),
		);

		const credentialExportResult = await this.credentialExporter.export({
			user: request.user,
			requirements: requirements.credentials,
			writer,
			// Routes project-owned credentials into their project namespace; others stay top-level.
			projectTargetsById:
				autoAddExportResult?.projectTargetsById ?? projectExportResult?.projectTargetsById,
		});

		const dataTableExportResult = await this.dataTableExporter.export({
			user: request.user,
			requirements: requirements.dataTables,
			writer,
			// Routes project-owned data tables into their project namespace; others stay top-level.
			projectTargetsById:
				autoAddExportResult?.projectTargetsById ?? projectExportResult?.projectTargetsById,
		});

		const manifestRequirements = this.buildManifestRequirements(
			credentialExportResult.requirements,
			dataTableExportResult.requirements,
		);

		const manifest = packageManifestSchema.parse({
			packageFormatVersion: FORMAT_VERSION,
			exportedAt: new Date().toISOString(),
			sourceN8nVersion: N8N_VERSION,
			sourceId: this.instanceSettings.instanceId,
			...(credentialExportResult.entries.length > 0
				? { credentials: credentialExportResult.entries }
				: {}),
			...(manifestRequirements ? { requirements: manifestRequirements } : {}),
			...(allWorkflowsInPackage.length > 0 ? { workflows: allWorkflowsInPackage } : {}),
			...(allFolders.length > 0 ? { folders: allFolders } : {}),
			...(allProjects.length > 0 ? { projects: allProjects } : {}),
		});

		writer.writeFile('manifest.json', JSON.stringify(manifest, null, '\t'));

		const stream = writer.finalize();

		this.eventService.emit('n8n-package-exported', {
			user: request.user,
			...(workflowExportResult?.entries.length
				? { workflowIds: workflowExportResult.entries.map(({ id }) => id) }
				: {}),
			...(folderExportResult?.entries.length
				? { folderIds: folderExportResult.entries.map(({ id }) => id) }
				: {}),
			...(projectExportResult?.entries.length
				? { projectIds: projectExportResult.entries.map(({ id }) => id) }
				: {}),
			counts: {
				workflows: allWorkflowsInPackage.length,
				folders: allFolders.length,
				credentials: credentialExportResult.entries.length,
				dataTables: dataTableExportResult.entries.length,
			},
		});

		return stream;
	}

	async importPackage(request: ImportPackageRequest): Promise<ImportResult> {
		const reader = new TarPackageReader(request.packageBuffer, this.packageImportConfig);
		const manifest = await this.packageParser.getManifest(reader);
		if (isProjectPackage(manifest)) {
			return await this.projectPackageImporter.import(request, reader, manifest);
		}
		return await this.workflowPackageImporter.import(request, reader, manifest);
	}

	filterWorkflowsAlreadyInFolders(workflowsInFolders: ManifestEntry[] = [], workflowIds: string[]) {
		const folderWorkflowIds = new Set(workflowsInFolders.map((entry) => entry.id) ?? []);
		return workflowIds.filter((id) => !folderWorkflowIds.has(id));
	}

	private buildWorkflowDependencySeeds(options: {
		topLevelWorkflows: ManifestEntry[];
		folderWorkflows: ManifestEntry[];
		projectWorkflows: ManifestEntry[];
	}): ExportedWorkflowDependencySeed[] {
		return [
			...options.topLevelWorkflows.map((entry) => ({
				workflowId: entry.id,
				origin: 'top-level' as const,
			})),
			...options.folderWorkflows.map((entry) => ({
				workflowId: entry.id,
				origin: 'folder' as const,
			})),
			...options.projectWorkflows.map((entry) => ({
				workflowId: entry.id,
				origin: 'project' as const,
			})),
		];
	}

	private dedupeManifestEntries(entries: ManifestEntry[]): ManifestEntry[] {
		const byId = new Map<string, ManifestEntry>();
		for (const entry of entries) {
			if (!byId.has(entry.id)) {
				byId.set(entry.id, entry);
			}
		}
		return [...byId.values()];
	}

	private buildManifestRequirements(
		credentials: PackageRequirements['credentials'],
		dataTables: PackageRequirements['dataTables'],
	): PackageRequirements | undefined {
		const requirements: PackageRequirements = {
			...(credentials?.length ? { credentials } : {}),
			...(dataTables?.length ? { dataTables } : {}),
		};
		return Object.keys(requirements).length > 0 ? requirements : undefined;
	}
}

function isProjectPackage(manifest: PackageManifest): boolean {
	return (manifest.projects?.length ?? 0) > 0;
}
