import { dateTimeString, ErrorResponseSchema, GenericActionResponseSchema } from '@common/schemas';
import { t } from 'elysia';

/** Company shape with counts — used by the admin company list. */
export const AdminCompanySchema = t.Object({
	id: t.String({ format: 'uuid' }),
	name: t.String(),
	status: t.String(),
	hawkbitTenantId: t.Union([t.String(), t.Null()]),
	createdAt: dateTimeString,
	updatedAt: dateTimeString,
	memberCount: t.Number(),
	deviceCount: t.Number(),
	pendingCount: t.Number(),
});

export const AdminCompanyListResponseSchema = t.Object({
	data: t.Array(AdminCompanySchema),
	total: t.Number(),
});

export const AdminCompanyDetailResponseSchema = t.Object({
	data: AdminCompanySchema,
});

export const AdminCompanyStatusUpdateSchema = t.Object(
	{
		status: t.Union([t.Literal('active'), t.Literal('suspended')], {
			description: 'New company status',
		}),
	},
	{ default: { status: 'suspended' } },
);

/** User shape with company count — used by the admin user list. */
export const AdminUserSchema = t.Object({
	id: t.String(),
	name: t.String(),
	email: t.String(),
	emailVerified: t.Boolean(),
	image: t.Union([t.String(), t.Null()]),
	createdAt: dateTimeString,
	updatedAt: dateTimeString,
	companyCount: t.Number(),
	isSuperAdmin: t.Boolean(),
});

export const AdminUserListResponseSchema = t.Object({
	data: t.Array(AdminUserSchema),
	total: t.Number(),
});

export const AdminDeviceSchema = t.Object({
	id: t.String({ format: 'uuid' }),
	companyId: t.Union([t.String({ format: 'uuid' }), t.Null()]),
	hawkbitTargetId: t.Union([t.String(), t.Null()]),
	name: t.String(),
	serialNumber: t.Union([t.String(), t.Null()]),
	serialDisplay: t.Union([t.String(), t.Null()]),
	status: t.String(),
	connectionStatus: t.Union([t.String(), t.Null()]),
	/** Firmware version of the device — reported via DDI, synced by the engine. */
	firmwareVersion: t.Union([t.String(), t.Null()]),
	/** Firmware version of the attached controller (LightDot peripheral). */
	controllerFirmwareVersion: t.Union([t.String(), t.Null()]),
	/** hawkBit update status — 'error' means the last OTA attempt failed. */
	hawkbitUpdateStatus: t.Union([t.String(), t.Null()]),
	/** Latest factory firmware version at query time (null = none published). */
	latestFirmwareVersion: t.Union([t.String(), t.Null()]),
	/** up_to_date | update_available | unknown | error | no_release */
	firmwareStatus: t.String(),
	createdAt: dateTimeString,
	updatedAt: dateTimeString,
	lastSeenAt: t.Union([dateTimeString, t.Null()]),
});

export const AdminDeviceListResponseSchema = t.Object({
	data: t.Array(AdminDeviceSchema),
	total: t.Number(),
});

export const AdminPendingDesignationSchema = t.Object({
	id: t.String({ format: 'uuid' }),
	companyId: t.String({ format: 'uuid' }),
	companyName: t.String(),
	email: t.String(),
	role: t.String(),
	claimedAt: t.Union([dateTimeString, t.Null()]),
	createdAt: dateTimeString,
});

export const AdminPendingDesignationListResponseSchema = t.Object({
	data: t.Array(AdminPendingDesignationSchema),
	total: t.Number(),
});

export { ErrorResponseSchema, GenericActionResponseSchema };

export const PollingTimeStateSchema = t.Object({
	effectiveSec: t.Integer({ description: 'Effective DDI polling interval in seconds' }),
	source: t.Union([t.Literal('override'), t.Literal('env-default')], {
		description:
			"'override' = runtime value set by a super admin; 'env-default' = HAWKBIT_POLLING_TIME",
	}),
	updatedBy: t.Union([t.String(), t.Null()]),
	updatedAt: t.Union([dateTimeString, t.Null()]),
});

export const PollingTimeResponseSchema = t.Object({
	data: PollingTimeStateSchema,
});

export const UpdatePollingTimeBodySchema = t.Object({
	pollingSec: t.Integer({
		minimum: 5,
		maximum: 86400,
		description: 'New global polling interval in seconds (must match the firmware poll cadence)',
	}),
});

// ── Observability retention settings (two-tier audit) ───────────────────

export const ObservabilitySettingSchema = t.Object({
	key: t.String({ description: 'platform_settings key (e.g. obs_auth_events_retention_days)' }),
	effective: t.Integer({ description: 'Effective retention in days' }),
	source: t.Union([t.Literal('override'), t.Literal('env-default')], {
		description: "'override' = super-admin row; 'env-default' = bootstrap default",
	}),
	updatedBy: t.Union([t.String(), t.Null()]),
	updatedAt: t.Union([t.Date(), t.Null()]),
	label: t.String(),
	description: t.String(),
	min: t.Integer(),
	max: t.Integer(),
	allowZero: t.Boolean({ description: 'Whether 0 (eternal/disabled) is accepted for this key' }),
});

export const ObservabilitySettingsResponseSchema = t.Object({
	data: t.Array(ObservabilitySettingSchema),
});

export const UpdateObservabilitySettingsBodySchema = t.Object({
	password: t.String({ minLength: 1, description: 'Caller password re-confirmation' }),
	overrides: t.Record(
		t.String(),
		t.Integer({
			minimum: 0,
			maximum: 3650,
			description:
				'Key → days. Only known keys are accepted; 0 is only valid for allowZero keys (server-side).',
		}),
		{ minProperties: 1, description: 'At least one setting must be provided' },
	),
});
