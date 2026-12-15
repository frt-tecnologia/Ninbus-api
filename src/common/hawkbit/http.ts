import { hawkbitConfig } from '@common/config/hawkbit';
import { appLogger } from '@common/logger';

/**
 * hawkBit Management API HTTP Client — Core infrastructure.
 *
 * Centralized client for all hawkBit API calls.
 * Uses HTTP Basic Auth (username:password).
 *
 * @see https://www.eclipse.org/hawkbit/apis/management/
 */

// ---------------------------------------------------------------------------
// Error class
// ---------------------------------------------------------------------------

export class HawkbitApiError extends Error {
	constructor(
		public readonly status: number,
		public readonly body: unknown,
		public readonly endpoint: string,
	) {
		super(`hawkBit API error ${status} on ${endpoint}: ${JSON.stringify(body)}`);
		this.name = 'HawkbitApiError';
	}
}

// ---------------------------------------------------------------------------
// HTTP infrastructure
// ---------------------------------------------------------------------------

interface HawkbitRequestOptions {
	method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
	path: string;
	body?: unknown;
	query?: Record<string, string | number | boolean | undefined>;
	headers?: Record<string, string>;
	timeout?: number;
	/** Return the raw binary body (artifact downloads) instead of parsing. */
	raw?: boolean;
}

function buildQueryString(params?: Record<string, string | number | boolean | undefined>): string {
	if (!params) return '';
	const parts = Object.entries(params)
		.filter(([, v]) => v !== undefined && v !== null)
		.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
	return parts.length > 0 ? `?${parts.join('&')}` : '';
}

function isRawBody(body: unknown): body is Uint8Array | ArrayBuffer {
	return body instanceof Uint8Array || body instanceof ArrayBuffer;
}

/**
 * hawkBit EntityNotFound (404 + errorCode hawkbit.server.error.repo.entityNotFound)
 * is an expected external state — e.g. a device row whose hawkbitTargetId points
 * at a target that does not exist in THIS hawkBit instance (dangling reference
 * after a DB restore / instance swap). It is a degraded-reference condition, not
 * a server failure: log at WARN, and only once per endpoint per TTL window so a
 * 5s sync cycle cannot flood the log with the same missing entity.
 */
const ENTITY_NOT_FOUND_CODE = 'hawkbit.server.error.repo.entityNotFound';
const entityNotFoundLoggedAt = new Map<string, number>();
const ENTITY_NOTFOUND_LOG_TTL_MS = 10 * 60 * 1000;

function logHawkbitApiError(
	status: number,
	errorBody: unknown,
	path: string,
	method: string,
): void {
	const errorCode =
		typeof errorBody === 'object' && errorBody !== null
			? (errorBody as { errorCode?: unknown }).errorCode
			: undefined;
	if (status === 404 && errorCode === ENTITY_NOT_FOUND_CODE) {
		const now = Date.now();
		const last = entityNotFoundLoggedAt.get(path) ?? 0;
		if (now - last > ENTITY_NOTFOUND_LOG_TTL_MS) {
			entityNotFoundLoggedAt.set(path, now);
			appLogger.warn({
				msg: 'hawkBit entity not found (dangling reference?)',
				status,
				endpoint: path,
				method,
				error: errorBody,
				note: 'Entity referenced by the API DB does not exist in this hawkBit instance. Repeats suppressed for 10min.',
			});
		}
		return;
	}
	appLogger.error({
		msg: 'hawkBit API error',
		status,
		endpoint: path,
		method,
		error: errorBody,
	});
}

export async function hawkbitRequest<T>(options: HawkbitRequestOptions): Promise<T> {
	const { method, path, body, query, headers = {}, timeout } = options;
	const url = `${hawkbitConfig.baseUrl}${path}${buildQueryString(query)}`;

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeout ?? hawkbitConfig.timeout);

	try {
		const fetchHeaders: Record<string, string> = {
			Authorization: `Basic ${btoa(`${hawkbitConfig.username}:${hawkbitConfig.password}`)}`,
			...headers,
		};

		if (body && !(body instanceof FormData) && !isRawBody(body) && !fetchHeaders['Content-Type']) {
			fetchHeaders['Content-Type'] = 'application/json';
		}

		let fetchBody: BodyInit | undefined;
		if (body instanceof FormData) {
			fetchBody = body;
		} else if (isRawBody(body)) {
			fetchBody = body;
		} else if (body) {
			fetchBody = JSON.stringify(body);
		}

		const response = await fetch(url, {
			method,
			headers: fetchHeaders,
			body: fetchBody,
			signal: controller.signal,
			...(hawkbitConfig.skipTls && { tls: { rejectUnauthorized: false } }),
		});

		if (!response.ok) {
			let errorBody: unknown;
			try {
				errorBody = await response.json();
			} catch {
				errorBody = await response.text();
			}

			logHawkbitApiError(response.status, errorBody, path, method);

			throw new HawkbitApiError(response.status, errorBody, path);
		}

		if (response.status === 204) return undefined as T;

		if (options.raw) return (await response.arrayBuffer()) as T;

		const contentType = response.headers.get('content-type') || '';
		if (contentType.includes('text/plain') || contentType.includes('application/octet-stream')) {
			return (await response.text()) as T;
		}

		return (await response.json()) as T;
	} catch (error) {
		if (error instanceof HawkbitApiError) throw error;
		// Wrap ALL network errors (connection refused, DNS failure, timeout)
		// in HawkbitApiError so route handlers can catch them consistently.
		// Bun fetch throws TypeError with "Unable to connect" on network failures.
		const message = error instanceof Error ? error.message : String(error);
		const status = (error as Error).name === 'AbortError' ? 408 : 503;
		appLogger.warn('[HAWKBIT] Network error on %s %s: %s', method, path, message);
		throw new HawkbitApiError(status, { error: message }, path);
	} finally {
		clearTimeout(timer);
	}
}
