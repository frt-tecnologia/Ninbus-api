import type {
	ActionResponse,
	DetailResponse,
	EnrichedDeployment,
	ListResponse,
	TargetDeploymentStatus,
	TargetStatusTrail,
} from '@/types/domain';
import { http } from './http';

/**
 * Deployment service — observability of OTA deployments (super admin view).
 *
 * Endpoints consumed (super admin bypasses companyRole via macro):
 *  GET /api/companies/:id/deployments                     → list deployments
 *  GET /api/companies/:id/deployments/:dsId/target-statuses
 *                                                          → per-device phase/progress
 *  GET /api/companies/:id/deployments/:dsId/targets/:targetId/status-trail
 *                                                          → device event timeline
 */
export const deploymentService = {
	async list(
		companyId: string,
		opts?: { offset?: number; limit?: number },
	): Promise<ListResponse<EnrichedDeployment>> {
		return http.get<ListResponse<EnrichedDeployment>>(`/companies/${companyId}/deployments`, opts);
	},

	/** DELETE /companies/:companyId/deployments/:deploymentId — removes a rollout (admin role). */
	/** Cancel: stops pending devices and keeps the deployment in the history. */
	async cancel(companyId: string, deploymentId: string | number): Promise<ActionResponse> {
		return http.delete<ActionResponse>(`/companies/${companyId}/deployments/${deploymentId}`);
	},

	/** Delete for good, history included. */
	async remove(companyId: string, deploymentId: string | number): Promise<ActionResponse> {
		return http.delete<ActionResponse>(`/companies/${companyId}/deployments/${deploymentId}`, {
			purge: 'true',
		});
	},

	/** Per-target status for a deployment (which devices updated / failed). */
	async targetStatuses(
		companyId: string,
		deploymentId: string | number,
	): Promise<ListResponse<TargetDeploymentStatus>> {
		return http.get<ListResponse<TargetDeploymentStatus>>(
			`/companies/${companyId}/deployments/${deploymentId}/target-statuses`,
			{ limit: 500 },
		);
	},

	async statusTrail(
		companyId: string,
		deploymentId: string,
		targetId: string,
	): Promise<TargetStatusTrail> {
		return http
			.get<DetailResponse<TargetStatusTrail>>(
				`/companies/${companyId}/deployments/${deploymentId}/targets/${targetId}/status-trail`,
			)
			.then((r) => r.data);
	},
};
