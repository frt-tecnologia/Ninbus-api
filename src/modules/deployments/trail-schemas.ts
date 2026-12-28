/**
 * Trail response schemas — enriched deployment status for frontend.
 */
import { OTA_DIAGNOSTIC_CODES } from '@common/types/ota-diagnostics';
import { t } from 'elysia';

/** Why a device is stuck or failed — stable codes for clients to localize. */
export const OtaDiagnosticSchema = t.Object({
	code: t.Union(
		OTA_DIAGNOSTIC_CODES.map((c) => t.Literal(c)),
		{
			description:
				'download_retry, download_exhausted, waiting_controller, controller_not_found, controller_apply_failed, staging_failed, artifact_invalid, firmware_not_applied, device_error, quota_near',
		},
	),
	source: t.Union([t.Literal('device'), t.Literal('inferred')], {
		description: 'device = the firmware reported it; inferred = deduced from the status history',
	}),
	reason: t.Optional(
		t.String({
			description:
				'waiting_controller: not_detected | connect_failed | bench_mode. staging_failed: format | open | reopen | write | close | init | finish | invalid',
		}),
	),
	attempt: t.Optional(t.Number()),
	errorCode: t.Optional(t.Number({ description: 'Device error code (negative errno)' })),
	bytesReceived: t.Optional(t.Number()),
	bytesTotal: t.Optional(t.Number()),
	since: t.Optional(t.Number({ description: 'Server time (ms) when the condition was seen' })),
	statusEntries: t.Optional(t.Number({ description: 'hawkBit status entries of this action' })),
	quotaNear: t.Optional(t.Boolean()),
	deviceMessage: t.Optional(t.String({ description: 'Raw device text (not localized)' })),
});

export const TargetActionStatusSchema = t.Object({
	id: t.Number(),
	type: t.String(),
	active: t.Boolean(),
	status: t.String(),
	createdAt: t.Optional(t.Number()),
	startedAt: t.Optional(
		t.Number({ description: "Epoch ms of the device's first report in this deployment" }),
	),
	finishedAt: t.Optional(
		t.Number({ description: 'Epoch ms of the closing report (success or error)' }),
	),
	phase: t.String({
		description:
			'Semantic phase: assigned, pending, downloading, downloaded, installing, installed, error, canceled, unknown',
	}),
	progress: t.Nullable(t.Number({ description: 'Download progress 0-100 or null' })),
	message: t.String({
		description: 'Latest status message from device or server (pt-BR fallback)',
	}),
	diagnostic: t.Optional(OtaDiagnosticSchema),
});

export const TargetDeploymentStatusSchema = t.Object({
	controllerId: t.String({
		description: 'hawkBit controllerId (HEX) — use in API calls, not on screen',
	}),
	serialDisplay: t.Optional(
		t.String({ description: 'Nominal serial to show people (e.g. 26.C.15.001.03414)' }),
	),
	name: t.String(),
	/** Device's CURRENT hawkBit state (in_sync = nothing pending), not this deployment's result. */
	updateStatus: t.String(),
	/** Result of THIS deployment on the device: installed | failed | canceled | in_progress | pending | unknown. */
	outcome: t.Optional(t.String()),
	action: t.Nullable(TargetActionStatusSchema),
});

export const EnrichedActionStatusEntrySchema = t.Object({
	id: t.Number(),
	type: t.String(),
	messages: t.Array(t.String()),
	reportedAt: t.Nullable(t.Number()),
	progress: t.Nullable(t.Number()),
	phase: t.String(),
	displayMessage: t.String(),
});

export const TargetStatusTrailDataSchema = t.Object({
	controllerId: t.String(),
	serialDisplay: t.Optional(
		t.String({ description: 'Nominal serial to show people (e.g. 26.C.15.001.03414)' }),
	),
	name: t.String(),
	actionId: t.Number(),
	actionType: t.String(),
	actionStatus: t.String(),
	active: t.Boolean(),
	phase: t.String(),
	progress: t.Nullable(t.Number()),
	currentMessage: t.String(),
	diagnostic: t.Optional(OtaDiagnosticSchema),
	trail: t.Array(EnrichedActionStatusEntrySchema),
});

export const TargetStatusesResponseSchema = t.Object({
	data: t.Array(TargetDeploymentStatusSchema),
	total: t.Number(),
});

export const TargetStatusTrailResponseSchema = t.Object({
	data: TargetStatusTrailDataSchema,
});
