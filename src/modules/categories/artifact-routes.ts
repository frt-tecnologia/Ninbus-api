import { getAuditIp } from '@common/audit/ip';
import { withAuth } from '@common/middleware/auth-guard';
import {
	CategoryArtifactsResponseSchema,
	ErrorResponseSchema,
	updateCategoryArtifactsSchema,
} from '@modules/categories/schemas';
import { logActivity } from '@modules/observability/activity-service';
import { Elysia, t } from 'elysia';
import {
	CategoryArtifactsError,
	type CategoryArtifactsErrorCode,
	updateCategoryArtifacts,
} from './artifact-service';

const ERROR_HTTP: Record<CategoryArtifactsErrorCode, { status: 400 | 404 | 409; error: string }> = {
	VALIDATION_ERROR: { status: 400, error: 'Validation error' },
	CATEGORY_NOT_FOUND: { status: 404, error: 'Not Found' },
	ARTIFACT_NOT_FOUND: { status: 404, error: 'Not Found' },
	ARTIFACT_IN_OTHER_CATEGORY: { status: 409, error: 'Conflict' },
};

/**
 * Category files — which artifacts the app shows inside a group. LOCAL ONLY (no hawkBit calls).
 *
 * - PATCH /:categoryId/artifacts → capability groups.manage
 */
export const categoryArtifactRoutes = withAuth(
	new Elysia({ prefix: '/api/companies/:companyId/categories' }),
).patch(
	'/:categoryId/artifacts',
	async ({ params, body, user, request, set }) => {
		try {
			const { categoryName, added, removed, moved } = await updateCategoryArtifacts({
				companyId: params.companyId,
				categoryId: params.categoryId,
				userId: user!.id,
				...body,
			});
			if (added.length > 0 || removed.length > 0) {
				await logActivity({
					actorUserId: user!.id,
					actorEmail: user!.email,
					companyId: params.companyId,
					action: 'category.updated',
					entityType: 'category',
					entityId: params.categoryId,
					entityLabel: categoryName,
					metadata: { artifactsAdded: added, artifactsRemoved: removed, artifactsMoved: moved },
					ipAddress: getAuditIp(request) ?? undefined,
				});
			}
			return {
				message: 'Category artifacts updated successfully',
				data: { added: added.length, removed: removed.length, moved: moved.length },
			};
		} catch (error) {
			if (error instanceof CategoryArtifactsError) {
				const http = ERROR_HTTP[error.code];
				set.status = http.status;
				return { error: http.error, code: error.code, message: error.message };
			}
			throw error;
		}
	},
	{
		auth: true,
		// Membership + suspended-company block; the permission itself is the capability.
		companyRole: 'observer',
		requireCapability: 'groups.manage',
		params: t.Object({
			companyId: t.String({ format: 'uuid' }),
			categoryId: t.String({ format: 'uuid' }),
		}),
		body: updateCategoryArtifactsSchema,
		detail: {
			tags: ['Categories'],
			summary: 'Add and remove artifacts of a category',
			description:
				'Changes which artifacts the app shows in this category, in one transaction (all or nothing). ' +
				'An artifact is in at most one category. Organization only: nothing is sent to devices, ' +
				'hawkBit is not called and deployments are not restricted.\n\n' +
				'- `add` already in this category: no change, no error.\n' +
				'- `add` in another category: moved if `moveFromOtherGroups` is true, otherwise 409.\n' +
				'- `remove` not in this category: ignored.\n\n' +
				'Error `code`s: 400 `VALIDATION_ERROR`, 403 `MISSING_CAPABILITY`, 404 `CATEGORY_NOT_FOUND`, ' +
				'404 `ARTIFACT_NOT_FOUND`, 409 `ARTIFACT_IN_OTHER_CATEGORY`. Requires `groups.manage`.',
		},
		response: {
			200: CategoryArtifactsResponseSchema,
			400: ErrorResponseSchema,
			401: ErrorResponseSchema,
			403: ErrorResponseSchema,
			404: ErrorResponseSchema,
			409: ErrorResponseSchema,
		},
	},
);
