/**
 * Shared response schemas and parameter schemas.
 *
 * Single definition = consistent Swagger docs + no duplication.
 * Each module's schemas.ts imports from here and extends as needed.
 */
import { t } from 'elysia';

// ── Drizzle Timestamp Overrides ─────────────────────────────────────────

/**
 * Use in response schemas for timestamp columns.
 * Accepts both Date objects (from Drizzle) and ISO strings (from JSON).
 * Elysia's t.Date() produces: anyOf[Date, date-time string, date string, number]
 */
export const dateTimeString = t.Date();

/**
 * Nullable variant for optional timestamp columns (e.g. lastSeenAt).
 */
export const nullableDateTimeString = t.Union([t.Date(), t.Null()]);

// ── Generic Responses ──────────────────────────────────────────────────

/** Standard error response — used on 4xx/5xx */
export const ErrorResponseSchema = t.Object({
	error: t.String({ description: 'Error type (e.g. "Not Found", "Forbidden")' }),
	message: t.String({ description: 'Human-readable error detail' }),
	/** Machine-readable error code (e.g. INVALID_PACKAGE, DUPLICATE_VERSION) —
	 *  present when the handler provides one (kept for the mobile/console UX). */
	code: t.Optional(t.String({ description: 'Machine-readable error code' })),
	/** 403 permission denials: the capability that was missing. */
	capability: t.Optional(t.String({ description: 'Missing capability (403)' })),
	/** 403 permission denials: the caller's role in the company. */
	role: t.Optional(t.String({ description: "Caller's company role (403)" })),
	/** 403 permission denials: the lowest role that has it by default. */
	requiredRole: t.Optional(t.String({ description: 'Minimum default role (403)' })),
});

/** Standard success response with message only */
export const GenericActionResponseSchema = t.Object({
	message: t.String({ description: 'Success message' }),
});
