import { missingCapability } from '@common/auth/forbidden';
import { NINBUS_ARTIFACT_TYPE_META } from '@common/hawkbit/client';
import { HawkbitApiError } from '@common/hawkbit/http';
import { appLogger } from '@common/logger';
import { withAuth } from '@common/middleware/auth-guard';
import {
	ArtifactTypeListResponseSchema,
	createOtaDeploymentSchema,
	DeploymentBusyResponseSchema,
	DeploymentCreateResponseSchema,
	DeploymentListResponseSchema,
	DeploymentResponseSchema,
	ErrorResponseSchema,
	GenericActionResponseSchema,
} from '@modules/deployments/schemas';
import { logActivity } from '@modules/observability/activity-service';
import { Elysia, t } from 'elysia';
import { DeploymentTargetBusyError } from './errors';
import * as service from './service';
import { DeploymentNotFoundError } from './service';

/**
 * Deployments Module — OTA deployment management via hawkBit.
 *
 * Role requirements:
 * - GET /artifact-types  → viewer (reference data)
 * - POST /               → operator (create deployment — writes to hawkBit)
 * - GET /                → viewer (list deployments)
 * - GET /:id             → viewer (view deployment)
 * - DELETE /:id          → admin (delete deployment)
 */
export const deploymentsModule = withAuth(
	new Elysia({ prefix: '/api/companies/:companyId/deployments' }),
)
	// GET /artifact-types — List supported artifact types
	.get(
		'/artifact-types',
		async () => {
			return {
				data: Object.entries(NINBUS_ARTIFACT_TYPE_META).map(([type, meta]) => ({
					type,
					...meta,
				})),
			};
		},
		{
			auth: true,
			companyRole: 'observer',
			params: t.Object({ companyId: t.String({ format: 'uuid' }) }),
			detail: {
				tags: ['Deployments'],
				summary: 'List supported artifact types',
				description:
					'All Ninbus artifact types with metadata (risk level, target, reboot requirement)',
			},
			response: {
				200: ArtifactTypeListResponseSchema,
				403: ErrorResponseSchema,
			},
		},
	)

	// POST / — Create OTA deployment
	.post(
		'/',
		async ({ params, body, user, set }) => {
			if (!body.deviceIds && !body.categoryIds && !body.allDevices) {
				set.status = 400;
				return {
					error: 'Bad Request',
					message: 'Must specify deviceIds, categoryIds, or allDevices',
				};
			}
			try {
				const deployment = await service.createDeployment(params.companyId, user.id, {
					name: body.name,
					artifactName: body.artifactName,
					artifactType: body.artifactType,
					version: body.version,
					deviceIds: body.deviceIds,
					categoryIds: body.categoryIds,
					allDevices: body.allDevices,
					supersede: body.supersede,
				});
				set.status = 201;

				await logActivity({
					actorUserId: user.id,
					actorEmail: user.email,
					companyId: params.companyId,
					action: 'deployment.created',
					entityType: 'deployment',
					entityId: String(deployment.dsId),
					entityLabel: body.name,
					metadata: {
						artifactName: body.artifactName,
						version: body.version,
						artifactType: body.artifactType,
						// In-flight actions this deploy force-closed (supersede=true) —
						// keeps the interruption visible in the audit feed.
						...(deployment.superseded.length > 0 && {
							supersededActions: deployment.superseded,
						}),
					},
				});

				// SSE: notify connected clients that deployment was created
				try {
					const { sseEmitter } = await import('@common/sse');
					sseEmitter.emit(params.companyId, 'deployment.created', {
						deploymentId: deployment.dsId,
						name: body.name,
						artifactType: body.artifactType ?? 'firmware',
					});
				} catch {
					/* SSE emission failure is non-critical */
				}

				await logActivity({
					actorUserId: user.id,
					actorEmail: user.email,
					companyId: params.companyId,
					action: 'deployment.created',
					entityType: 'deployment',
					entityId: String(deployment.dsId),
					entityLabel: body.name,
					metadata: {
						artifactType: body.artifactType ?? null,
						artifactName: body.artifactName ?? null,
						targetCount: deployment.targetsAssigned ?? 0,
					},
				});

				return { message: 'Deployment created successfully', data: deployment };
			} catch (error: any) {
				if (error instanceof DeploymentTargetBusyError) {
					set.status = 409;
					return {
						error: 'Conflict',
						message: error.message,
						code: error.code,
						busyTargets: error.busyTargets,
					};
				}
				if (error instanceof HawkbitApiError) {
					if (error.status === 409) {
						set.status = 409;
						return {
							error: 'Conflict',
							message: 'Distribution Set collision in hawkBit — please retry.',
						};
					}
					appLogger.error(
						'[DEPLOYMENTS] hawkBit API error: %s',
						`${error.status} ${error.message}`,
					);
					set.status = 502;
					const detail =
						typeof error.body === 'object' && error.body && 'message' in error.body
							? (error.body as any).message
							: error.message;
					return {
						error: 'Bad Gateway',
						message: `hawkBit returned error (${error.status}): ${detail}`,
					};
				}
				if (
					error.message?.includes('not found') ||
					error.message?.includes('not compatible') ||
					error.message?.includes('No eligible')
				) {
					set.status = 422;
					return { error: 'Unprocessable Entity', message: error.message };
				}
				appLogger.warn('[DEPLOYMENTS] Failed to create:', error?.constructor?.name, error?.message);
				set.status = 503;
				return {
					error: 'Service Unavailable',
					message: `Deployment creation failed: ${error?.message ?? 'unknown error'}`,
				};
			}
		},
		{
			auth: true,
			requireCapability: 'rollouts.create',
			params: t.Object({ companyId: t.String({ format: 'uuid' }) }),
			body: createOtaDeploymentSchema,
			detail: {
				tags: ['Deployments'],
				summary: 'Create OTA deployment',
				description:
					'Creates a Distribution Set in hawkBit and assigns it to target devices. ' +
					'Requires operator role or above.',
			},
			response: {
				201: DeploymentCreateResponseSchema,
				400: ErrorResponseSchema,
				403: ErrorResponseSchema,
				409: DeploymentBusyResponseSchema,
				422: ErrorResponseSchema,
				503: ErrorResponseSchema,
			},
		},
	)

	// GET / — List deployments for this company only
	.get(
		'/',
		async ({ params, query, set }) => {
			try {
				const result = await service.listDeployments(params.companyId, {
					offset: query?.offset,
					limit: query?.limit,
				});
				return result;
			} catch (error) {
				appLogger.warn(
					'[DEPLOYMENTS] Failed to list: %s',
					error instanceof Error ? error.message : String(error),
				);
				set.status = 503;
				return {
					error: 'Service Unavailable',
					message: 'Deployment service (hawkBit) is currently unavailable',
				};
			}
		},
		{
			auth: true,
			companyRole: 'observer',
			params: t.Object({ companyId: t.String({ format: 'uuid' }) }),
			query: t.Object({
				offset: t.Optional(t.Number()),
				limit: t.Optional(t.Number({ maximum: 500 })),
			}),
			detail: {
				tags: ['Deployments'],
				summary: 'List deployments (Distribution Sets) for this company',
			},
			response: {
				200: DeploymentListResponseSchema,
				403: ErrorResponseSchema,
				503: ErrorResponseSchema,
			},
		},
	)

	// GET /:deploymentId — Get deployment details
	.get(
		'/:deploymentId',
		async ({ params, set }) => {
			try {
				const deployment = await service.getDeployment(
					params.companyId,
					Number(params.deploymentId),
				);
				return { data: deployment };
			} catch (error) {
				if (error instanceof DeploymentNotFoundError) {
					set.status = 404;
					return { error: 'Not Found', message: error.message };
				}
				set.status = 404;
				return { error: 'Not Found', message: 'Deployment not found' };
			}
		},
		{
			auth: true,
			companyRole: 'observer',
			params: t.Object({
				companyId: t.String({ format: 'uuid' }),
				deploymentId: t.String({ description: 'hawkBit Distribution Set ID' }),
			}),
			detail: { tags: ['Deployments'], summary: 'Get deployment (Distribution Set) details' },
			response: {
				200: DeploymentResponseSchema,
				403: ErrorResponseSchema,
				404: ErrorResponseSchema,
				503: ErrorResponseSchema,
			},
		},
	)

	// DELETE /:deploymentId — Delete deployment
	.delete(
		'/:deploymentId',
		async ({ params, query, user, set, companyPermissions, companyRole }: any) => {
			// Cancelling needs rollouts.abort (route check); deleting the history
			// entry for good is a separate capability.
			if (query.purge === 'true' && !companyPermissions?.has('rollouts.delete')) {
				set.status = 403;
				return missingCapability('rollouts.delete', companyRole);
			}
			try {
				const dsId = Number(params.deploymentId);
				// Default (the route the mobile app already calls): cancel and KEEP the
				// deployment in the history. `?purge=true` deletes it for good.
				if (query.purge !== 'true') {
					const result = await service.cancelDeployment(dsId, params.companyId, user.id);
					if (result.canceled) {
						await logActivity({
							actorUserId: user.id,
							actorEmail: user.email,
							companyId: params.companyId,
							action: 'deployment.canceled',
							entityType: 'deployment',
							entityId: params.deploymentId,
							metadata: { stoppedTargets: result.stoppedTargets.length },
						});
					}
					return {
						message: result.canceled
							? 'Deployment cancelled successfully'
							: 'Deployment already cancelled',
					};
				}
				await service.deleteDeployment(dsId, params.companyId);
				await logActivity({
					actorUserId: user.id,
					actorEmail: user.email,
					companyId: params.companyId,
					action: 'deployment.deleted',
					entityType: 'deployment',
					entityId: params.deploymentId,
				});
				return { message: 'Deployment deleted successfully' };
			} catch (error: any) {
				if (error instanceof DeploymentNotFoundError) {
					set.status = 404;
					return { error: 'Not Found', message: error.message };
				}
				if (error?.status === 404) {
					set.status = 404;
					return { error: 'Not Found', message: 'Deployment not found' };
				}
				appLogger.warn('[DEPLOYMENTS] Delete failed: %s', error?.message ?? String(error));
				set.status = 503;
				return {
					error: 'Service Unavailable',
					message: `Failed to delete deployment: ${error?.message ?? 'hawkBit error'}`,
				};
			}
		},
		{
			auth: true,
			requireCapability: 'rollouts.abort',
			params: t.Object({
				companyId: t.String({ format: 'uuid' }),
				deploymentId: t.String({ description: 'hawkBit Distribution Set ID' }),
			}),
			query: t.Object({
				purge: t.Optional(
					t.String({ description: '"true" deletes the deployment and its history for good' }),
				),
			}),
			detail: {
				tags: ['Deployments'],
				summary: 'Cancel deployment (or delete with ?purge=true)',
				description:
					'Default: cancels the deployment. Open device actions of this deployment are ' +
					'closed, so devices stop being offered it, and the deployment stays listed with ' +
					'status "canceled" (record, Distribution Set and artifact are kept). Idempotent. ' +
					'With ?purge=true: deletes the Distribution Set and the local record. ' +
					'Cancel requires the rollouts.abort capability (operator by default); ' +
					'?purge=true also requires rollouts.delete (manager by default).',
			},
			response: {
				200: GenericActionResponseSchema,
				403: ErrorResponseSchema,
				404: ErrorResponseSchema,
				503: ErrorResponseSchema,
			},
		},
	);
