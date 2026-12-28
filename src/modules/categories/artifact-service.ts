/**
 * App-side file groups: which category (at most one) each artifact is shown in.
 *
 * LOCAL ONLY and display only: never calls hawkBit, never restricts deployments.
 */
import { db } from '@common/db';
import { artifacts, categories, categoryArtifacts } from '@common/db/schema';
import { and, asc, eq, inArray } from 'drizzle-orm';

export type CategoryArtifactsErrorCode =
	| 'VALIDATION_ERROR'
	| 'CATEGORY_NOT_FOUND'
	| 'ARTIFACT_NOT_FOUND'
	| 'ARTIFACT_IN_OTHER_CATEGORY';

export class CategoryArtifactsError extends Error {
	constructor(
		public readonly code: CategoryArtifactsErrorCode,
		message: string,
	) {
		super(message);
		this.name = 'CategoryArtifactsError';
	}
}

export interface UpdateCategoryArtifactsInput {
	companyId: string;
	categoryId: string;
	userId: string;
	add?: number[];
	remove?: number[];
	moveFromOtherGroups?: boolean;
}

export interface UpdateCategoryArtifactsResult {
	categoryName: string;
	added: number[];
	removed: number[];
	/** Subset of `added` that came from another category. */
	moved: Array<{ artifactId: number; fromCategoryId: string }>;
}

/** Add/remove artifacts of one category, all-or-nothing. Repeating the call is a no-op. */
export async function updateCategoryArtifacts(
	input: UpdateCategoryArtifactsInput,
): Promise<UpdateCategoryArtifactsResult> {
	const { companyId, categoryId, userId, moveFromOtherGroups = false } = input;
	const add = [...new Set(input.add ?? [])];
	const remove = [...new Set(input.remove ?? [])];

	if (add.length === 0 && remove.length === 0) {
		throw new CategoryArtifactsError('VALIDATION_ERROR', 'add and remove cannot both be empty');
	}
	const removeSet = new Set(remove);
	if (add.some((id) => removeSet.has(id))) {
		throw new CategoryArtifactsError(
			'VALIDATION_ERROR',
			'The same artifact cannot be in both add and remove',
		);
	}

	return await db.transaction(async (tx) => {
		// Keeps the category from being deleted until commit.
		const [category] = await tx
			.select({ name: categories.name })
			.from(categories)
			.where(and(eq(categories.id, categoryId), eq(categories.companyId, companyId)))
			.for('key share');
		if (!category) {
			throw new CategoryArtifactsError('CATEGORY_NOT_FOUND', 'Category not found');
		}

		// Locking the artifact rows serializes concurrent changes, even for artifacts
		// that have no group row yet. The fixed order avoids deadlocks.
		const owned = await tx
			.select({ id: artifacts.hawkbitSmId })
			.from(artifacts)
			.where(
				and(
					eq(artifacts.companyId, companyId),
					inArray(artifacts.hawkbitSmId, [...add, ...remove]),
				),
			)
			.orderBy(asc(artifacts.hawkbitSmId))
			.for('no key update');
		const ownedIds = new Set(owned.map((a) => a.id));
		const missing = add.filter((id) => !ownedIds.has(id));
		if (missing.length > 0) {
			throw new CategoryArtifactsError(
				'ARTIFACT_NOT_FOUND',
				`Artifacts not found in this company: ${missing.join(', ')}`,
			);
		}

		// Read AFTER the locks, so this is the committed state.
		const current =
			add.length === 0
				? []
				: await tx
						.select({
							artifactId: categoryArtifacts.artifactId,
							categoryId: categoryArtifacts.categoryId,
						})
						.from(categoryArtifacts)
						.where(
							and(
								eq(categoryArtifacts.companyId, companyId),
								inArray(categoryArtifacts.artifactId, add),
							),
						);
		const moved = current
			.filter((c) => c.categoryId !== categoryId)
			.map((c) => ({ artifactId: c.artifactId, fromCategoryId: c.categoryId }));
		if (moved.length > 0 && !moveFromOtherGroups) {
			throw new CategoryArtifactsError(
				'ARTIFACT_IN_OTHER_CATEGORY',
				`Artifacts already in another category: ${moved.map((m) => m.artifactId).join(', ')}`,
			);
		}

		const alreadyHere = new Set(
			current.filter((c) => c.categoryId === categoryId).map((c) => c.artifactId),
		);
		const added = add.filter((id) => !alreadyHere.has(id));
		if (added.length > 0) {
			const assignment = { categoryId, assignedBy: userId, assignedAt: new Date() };
			await tx
				.insert(categoryArtifacts)
				.values(added.map((artifactId) => ({ companyId, artifactId, ...assignment })))
				.onConflictDoUpdate({
					target: [categoryArtifacts.companyId, categoryArtifacts.artifactId],
					set: assignment,
				});
		}

		const removed =
			remove.length === 0
				? []
				: await tx
						.delete(categoryArtifacts)
						.where(
							and(
								eq(categoryArtifacts.companyId, companyId),
								eq(categoryArtifacts.categoryId, categoryId),
								inArray(categoryArtifacts.artifactId, remove),
							),
						)
						.returning({ artifactId: categoryArtifacts.artifactId });

		return {
			categoryName: category.name,
			added,
			removed: removed.map((r) => r.artifactId),
			moved,
		};
	});
}
