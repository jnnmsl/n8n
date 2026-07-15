import type { Folder, Project, User, WorkflowEntity } from '@n8n/db';
import { SharedWorkflowRepository } from '@n8n/db';
import { Service } from '@n8n/di';
import { In } from '@n8n/typeorm';

import { FolderFinderService } from '@/services/folder-finder.service';
import { ProjectService } from '@/services/project.service.ee';
import { WorkflowFinderService } from '@/workflows/workflow-finder.service';

import {
	PackageExportBlockedError,
	assertEveryRequestedEntityAccessible,
} from '../package-export.errors';
import { extractSubWorkflowRequirements } from './sub-workflow-requirements';

export type WorkflowDependencyOrigin = 'top-level' | 'folder' | 'project';
export type WorkflowDependencyPlacement = WorkflowDependencyOrigin;

export interface ExportedWorkflowDependencySeed {
	workflowId: string;
	origin: WorkflowDependencyOrigin;
}

export interface StaticWorkflowDependency {
	workflow: WorkflowEntity;
	placement: WorkflowDependencyPlacement;
	ownerProject: Project;
	folderChain: Folder[];
}

export interface StaticWorkflowDependencyResolution {
	exportedWorkflowIds: Set<string>;
	autoAddedWorkflowIds: Set<string>;
	autoAddedWorkflows: StaticWorkflowDependency[];
}

@Service()
export class StaticWorkflowDependencyResolver {
	constructor(
		private readonly workflowFinder: WorkflowFinderService,
		private readonly folderFinder: FolderFinderService,
		private readonly projectService: ProjectService,
		private readonly sharedWorkflowRepository: SharedWorkflowRepository,
	) {}

	async resolve(options: {
		user: User;
		seeds: ExportedWorkflowDependencySeed[];
	}): Promise<StaticWorkflowDependencyResolution> {
		const exportedWorkflowIds = new Set(options.seeds.map(({ workflowId }) => workflowId));
		const originsByWorkflowId = this.buildInitialOrigins(options.seeds);
		const processedOriginKeysByWorkflowId = new Map<string, string>();
		const pendingWorkflowIds = new Set(exportedWorkflowIds);
		const discoveredWorkflowIds = new Set(exportedWorkflowIds);
		const workflowsById = new Map<string, WorkflowEntity>();

		while (pendingWorkflowIds.size > 0) {
			const batchIds = [...pendingWorkflowIds];
			pendingWorkflowIds.clear();

			const workflows = await this.findExportableWorkflows(options.user, batchIds);
			for (const workflow of workflows) {
				workflowsById.set(workflow.id, workflow);
			}

			for (const workflow of workflows) {
				const origins = originsByWorkflowId.get(workflow.id) ?? new Set<WorkflowDependencyOrigin>();
				const originKey = this.originKey(origins);
				if (processedOriginKeysByWorkflowId.get(workflow.id) === originKey) continue;
				processedOriginKeysByWorkflowId.set(workflow.id, originKey);

				for (const reference of extractSubWorkflowRequirements(workflow)) {
					discoveredWorkflowIds.add(reference.referencedWorkflowId);
					const nextOrigins = originsByWorkflowId.get(reference.referencedWorkflowId) ?? new Set();
					const previousOriginKey = this.originKey(nextOrigins);
					for (const origin of origins) {
						nextOrigins.add(origin);
					}
					originsByWorkflowId.set(reference.referencedWorkflowId, nextOrigins);

					if (
						!processedOriginKeysByWorkflowId.has(reference.referencedWorkflowId) ||
						this.originKey(nextOrigins) !== previousOriginKey
					) {
						pendingWorkflowIds.add(reference.referencedWorkflowId);
					}
				}
			}
		}

		const autoAddedWorkflowIds = new Set(
			[...discoveredWorkflowIds].filter((workflowId) => !exportedWorkflowIds.has(workflowId)),
		);

		const autoAddedWorkflows = await this.buildAutoAddedWorkflows({
			user: options.user,
			workflowIds: [...autoAddedWorkflowIds],
			originsByWorkflowId,
			workflowsById,
		});

		return { exportedWorkflowIds, autoAddedWorkflowIds, autoAddedWorkflows };
	}

	private buildInitialOrigins(
		seeds: ExportedWorkflowDependencySeed[],
	): Map<string, Set<WorkflowDependencyOrigin>> {
		const originsByWorkflowId = new Map<string, Set<WorkflowDependencyOrigin>>();
		for (const { workflowId, origin } of seeds) {
			const origins = originsByWorkflowId.get(workflowId) ?? new Set<WorkflowDependencyOrigin>();
			origins.add(origin);
			originsByWorkflowId.set(workflowId, origins);
		}
		return originsByWorkflowId;
	}

	private async findExportableWorkflows(
		user: User,
		workflowIds: string[],
	): Promise<WorkflowEntity[]> {
		const workflows = await this.workflowFinder.findWorkflowsByIdsForUser(
			workflowIds,
			user,
			['workflow:export'],
			{ includeParentFolder: true },
		);

		await assertEveryRequestedEntityAccessible(
			'workflow',
			workflowIds,
			workflows,
			async (ids) => await this.workflowFinder.findExistingWorkflowIds(ids),
		);

		return workflows;
	}

	private async buildAutoAddedWorkflows(options: {
		user: User;
		workflowIds: string[];
		originsByWorkflowId: Map<string, Set<WorkflowDependencyOrigin>>;
		workflowsById: Map<string, WorkflowEntity>;
	}): Promise<StaticWorkflowDependency[]> {
		if (options.workflowIds.length === 0) return [];

		const ownersByWorkflowId = await this.findOwnerProjects(options.workflowIds);
		const placementsByWorkflowId = new Map(
			options.workflowIds.map((workflowId) => [
				workflowId,
				this.choosePlacement(options.originsByWorkflowId.get(workflowId)),
			]),
		);

		const folderIds = options.workflowIds
			.map((workflowId) => options.workflowsById.get(workflowId))
			.filter((workflow): workflow is WorkflowEntity => workflow !== undefined)
			.filter((workflow) => placementsByWorkflowId.get(workflow.id) !== 'top-level')
			.map((workflow) => workflow.parentFolder?.id)
			.filter((folderId): folderId is string => folderId !== undefined);

		const folderChainsByFolderId = await this.findAccessibleFolderChains(options.user, folderIds);

		const projectIds = [
			...new Set(
				options.workflowIds
					.filter((workflowId) => placementsByWorkflowId.get(workflowId) === 'project')
					.map((workflowId) => ownersByWorkflowId.get(workflowId)?.id)
					.filter((projectId): projectId is string => projectId !== undefined),
			),
		];
		const accessibleProjectsById = await this.findAccessibleProjects(options.user, projectIds);

		return options.workflowIds.map((workflowId) => {
			const workflow = options.workflowsById.get(workflowId);
			const ownerProject = ownersByWorkflowId.get(workflowId);
			if (!workflow || !ownerProject) {
				throw new PackageExportBlockedError(
					'Static sub-workflow dependency could not be resolved. Export aborted.',
				);
			}

			let placement = placementsByWorkflowId.get(workflowId) ?? 'top-level';
			if (placement === 'folder' && !workflow.parentFolder) {
				placement = 'top-level';
			}

			if (placement === 'project' && !accessibleProjectsById.has(ownerProject.id)) {
				throw new PackageExportBlockedError(
					'Static sub-workflow dependency project metadata is not accessible. Export aborted.',
				);
			}

			const folderChain = workflow.parentFolder
				? (folderChainsByFolderId.get(workflow.parentFolder.id) ?? [])
				: [];
			if (placement !== 'top-level' && workflow.parentFolder && folderChain.length === 0) {
				throw new PackageExportBlockedError(
					'Static sub-workflow dependency folder metadata is not accessible. Export aborted.',
				);
			}

			return { workflow, placement, ownerProject, folderChain };
		});
	}

	private choosePlacement(
		origins: Set<WorkflowDependencyOrigin> | undefined,
	): WorkflowDependencyPlacement {
		if (origins?.has('project')) return 'project';
		if (origins?.has('folder')) return 'folder';
		return 'top-level';
	}

	private originKey(origins: Set<WorkflowDependencyOrigin>): string {
		return [...origins].sort().join('|');
	}

	private async findOwnerProjects(workflowIds: string[]): Promise<Map<string, Project>> {
		const ownerRows = await this.sharedWorkflowRepository.find({
			where: { workflowId: In(workflowIds), role: 'workflow:owner' },
			relations: { project: true },
		});

		return new Map(ownerRows.map(({ workflowId, project }) => [workflowId, project]));
	}

	private async findAccessibleFolderChains(
		user: User,
		folderIds: string[],
	): Promise<Map<string, Folder[]>> {
		const uniqueFolderIds = [...new Set(folderIds)];
		const folderChainsByFolderId = await this.folderFinder.findFolderAncestorChainsForUser(
			uniqueFolderIds,
			user,
			['folder:read'],
		);

		await assertEveryRequestedEntityAccessible(
			'folder',
			uniqueFolderIds,
			[...folderChainsByFolderId.values()]
				.map((chain) => chain.at(-1))
				.filter((folder): folder is Folder => folder !== undefined),
			async (ids) => await this.folderFinder.findExistingFolderIds(ids),
		);

		return folderChainsByFolderId;
	}

	private async findAccessibleProjects(
		user: User,
		projectIds: string[],
	): Promise<Map<string, Project>> {
		const projects = await this.projectService.findProjectsByIdsForUser(user, projectIds, [
			'project:export',
		]);

		await assertEveryRequestedEntityAccessible(
			'project',
			projectIds,
			projects,
			async (ids) => await this.projectService.findExistingProjectIds(ids),
		);

		return new Map(projects.map((project) => [project.id, project]));
	}
}
