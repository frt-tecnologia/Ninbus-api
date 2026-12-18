import { env } from '@common/config/env';
/**
 * SSE Event Emitter — company-scoped real-time push.
 * W3C SSE format: id: N\nevent: type\ndata: json\n\n
 */
import { appLogger } from '@common/logger';
import { statusCoalescer } from './status-coalescer';

export interface SseEvent {
	event: string;
	data: Record<string, unknown>;
}

interface SseConnection {
	controller: ReadableStreamDefaultController;
	companyId: string;
	/** Identity snapshot — kept for presence (who is connected, since when). */
	userId: string | null;
	email: string | null;
	connectedAt: Date;
	lastSendAt: Date | null;
	lastEventId: number;
}

/** SSE comment frame — flushes through proxies/ALBs without producing a client
 *  event (lines starting with `:` are ignored by EventSource). Used as a
 *  keepalive between heartbeats to defeat aggressive buffering + idle timeouts. */
const KEEPALIVE_FRAME = new TextEncoder().encode(': keepalive\n\n');

// ---------------------------------------------------------------------------
// SSE formatting
// ---------------------------------------------------------------------------

function formatSSE(id: number, event: string, data: Record<string, unknown>): string {
	const json = JSON.stringify(data);
	return `id: ${id}\nevent: ${event}\ndata: ${json}\n\n`;
}

// ---------------------------------------------------------------------------
// Emitter singleton
// ---------------------------------------------------------------------------

class SseEmitter {
	private connections = new Map<string, Set<SseConnection>>();
	private globalEventId = 0;
	private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
	private readonly maxPerCompany: number;
	private readonly heartbeatMs: number;

	constructor() {
		this.maxPerCompany = env.SSE_MAX_CONNECTIONS_PER_COMPANY ?? 50;
		this.heartbeatMs = (env.SSE_HEARTBEAT_SEC ?? 30) * 1000;
	}

	// -------------------------------------------------------------------------
	// Connection management
	// -------------------------------------------------------------------------

	/** Identity carried with a connection (presence). */
	addConnection(
		companyId: string,
		controller: ReadableStreamDefaultController,
		identity?: { userId: string | null; email: string | null },
	): SseConnection {
		let companyConns = this.connections.get(companyId);
		if (!companyConns) {
			companyConns = new Set();
			this.connections.set(companyId, companyConns);
		}

		// Enforce max connections — evict oldest
		if (companyConns.size >= this.maxPerCompany) {
			const oldest = [...companyConns][0]!;
			this.closeConnection(oldest);
			appLogger.debug(
				`[SSE] Evicted oldest connection for company ${companyId} (max ${this.maxPerCompany})`,
			);
		}

		const conn: SseConnection = {
			controller,
			companyId,
			userId: identity?.userId ?? null,
			email: identity?.email ?? null,
			connectedAt: new Date(),
			lastSendAt: null,
			lastEventId: this.globalEventId,
		};

		companyConns.add(conn);

		// Send connected event immediately (also forces the first byte out —
		// critical for defeating proxy/ALB buffering that may otherwise hold
		// the response until an idle timeout kills it).
		this.sendToConnection(conn, 'connected', {
			companyId,
			timestamp: new Date().toISOString(),
		});

		appLogger.info(
			'[SSE] Connection opened for company %s (%d active)',
			companyId,
			companyConns.size,
		);
		return conn;
	}

	/**
	 * Remove a connection (client disconnected or error).
	 */
	removeConnection(conn: SseConnection): void {
		const companyConns = this.connections.get(conn.companyId);
		if (companyConns) {
			companyConns.delete(conn);
			if (companyConns.size === 0) {
				this.connections.delete(conn.companyId);
			}
		}
	}

	/**
	 * Close a connection gracefully — send close signal and remove.
	 */
	private closeConnection(conn: SseConnection): void {
		try {
			conn.controller.close();
		} catch {
			// Already closed — ignore
		}
		this.removeConnection(conn);
	}

	// -------------------------------------------------------------------------
	// Event emission
	// -------------------------------------------------------------------------

	/**
	 * Emit an event to ALL connections of a specific company.
	 */
	emit(companyId: string, event: string, data: Record<string, unknown>): void {
		const companyConns = this.connections.get(companyId);
		if (companyConns && companyConns.size > 0) {
			for (const conn of companyConns) {
				this.sendToConnection(conn, event, data);
			}
		}

		// Also send to global listeners (admin dashboard)
		const globalConns = this.connections.get('__global__');
		if (globalConns && globalConns.size > 0) {
			for (const conn of globalConns) {
				this.sendToConnection(conn, event, { ...data, _companyId: companyId });
			}
		}
	}

	/**
	 * Emit an event with PRE-SERIALISED payload — the JSON is encoded to a
	 * Uint8Array exactly ONCE and the same buffer is enqueued to every
	 * connection. Use for high-volume / large-payload events (e.g. the
	 * coalesced `devices.batch` with hundreds of deltas).
	 *
	 * For 1000 connections this avoids 1000× redundant JSON.stringify + encode
	 * calls — the dominant CPU cost at scale.
	 */
	emitBulk(companyId: string, event: string, data: Record<string, unknown>): void {
		const companyConns = this.connections.get(companyId);
		const globalConns = this.connections.get('__global__');
		const hasLocal = companyConns && companyConns.size > 0;
		const hasGlobal = globalConns && globalConns.size > 0;
		if (!hasLocal && !hasGlobal) return;

		// Pre-serialise ONCE for company connections.
		if (hasLocal) {
			const id = ++this.globalEventId;
			const frame = this.encodeFrame(id, event, data);
			for (const conn of companyConns!) {
				this.enqueueBulk(conn, id, frame);
			}
		}
		// Global connections get a copy with _companyId — needs its own frame.
		if (hasGlobal) {
			const id = ++this.globalEventId;
			const frame = this.encodeFrame(id, event, { ...data, _companyId: companyId });
			for (const conn of globalConns!) {
				this.enqueueBulk(conn, id, frame);
			}
		}
	}

	/** Encode an SSE frame to a reusable Uint8Array (no per-connection work). */
	private encodeFrame(id: number, event: string, data: Record<string, unknown>): Uint8Array {
		return new TextEncoder().encode(formatSSE(id, event, data));
	}

	/** Enqueue a pre-encoded frame to a connection (bulk path). */
	private enqueueBulk(conn: SseConnection, id: number, frame: Uint8Array): void {
		try {
			conn.lastEventId = id;
			conn.controller.enqueue(frame);
			conn.lastSendAt = new Date();
		} catch (error) {
			appLogger.debug(`[SSE] Bulk send failed, removing: ${error}`);
			this.removeConnection(conn);
		}
	}

	/** Whether a company has ANY active SSE connection.
	 *  Used by the status coalescer to short-circuit buffering when nobody is
	 *  listening — the key scale lever (idle companies cost ~zero CPU). */
	hasCompanyConnections(companyId: string): boolean {
		const conns = this.connections.get(companyId);
		return !!conns && conns.size > 0;
	}

	/**
	 * Send a single event to one connection.
	 */
	private sendToConnection(
		conn: SseConnection,
		event: string,
		data: Record<string, unknown>,
	): void {
		try {
			this.globalEventId++;
			conn.lastEventId = this.globalEventId;
			const sseString = formatSSE(conn.lastEventId, event, data);
			conn.controller.enqueue(new TextEncoder().encode(sseString));
			conn.lastSendAt = new Date();
		} catch (error) {
			// Connection likely closed — clean up
			appLogger.debug(`[SSE] Failed to send to connection, removing: ${error}`);
			this.removeConnection(conn);
		}
	}

	// -------------------------------------------------------------------------
	// Heartbeat & cleanup
	// -------------------------------------------------------------------------

	/**
	 * Start the heartbeat timer. Called at app startup.
	 */
	startHeartbeat(): void {
		if (this.heartbeatTimer) return;

		this.heartbeatTimer = setInterval(() => this.runHeartbeat(), this.heartbeatMs);
		// Start the status coalescer flush timer alongside the heartbeat.
		statusCoalescer.start();

		appLogger.info(
			`[SSE] Heartbeat started (interval: ${this.heartbeatMs / 1000}s, max/company: ${this.maxPerCompany})`,
		);
	}

	/** Run one heartbeat cycle — send to all active connections, cleanup stale.
	 *  Sends BOTH a keepalive comment (forces proxy/ALB flush — comments are
	 *  invisible to EventSource) AND a heartbeat EVENT (the Flutter client's
	 *  SseEventType.heartbeat handler relies on this to confirm the connection
	 *  is alive; a comment alone would never trigger it). */
	private runHeartbeat(): void {
		const now = Date.now();
		let active = 0;

		for (const [companyId, companyConns] of this.connections) {
			for (const conn of companyConns) {
				// Stale = no send for 5 minutes
				if (conn.lastSendAt && now - conn.lastSendAt.getTime() > 300_000) {
					this.closeConnection(conn);
					continue;
				}

				try {
					// 1. Keepalive comment — flushes buffers through ALB/nginx.
					conn.controller.enqueue(KEEPALIVE_FRAME);
					// 2. heartbeat EVENT — Flutter's SseEventType.heartbeat handler needs
					//    this to mark the connection alive (a bare comment is ignored by
					//    the W3C parser and would never fire the handler).
					this.sendToConnection(conn, 'heartbeat', { timestamp: new Date().toISOString() });
					active++;
				} catch {
					this.removeConnection(conn);
				}
			}
			if (companyConns.size === 0) this.connections.delete(companyId);
		}

		if (active > 0) appLogger.debug('[SSE] Heartbeat: %d connections', active);
	}

	/**
	 * Stop the heartbeat timer. Called on graceful shutdown.
	 */
	stopHeartbeat(): void {
		if (this.heartbeatTimer) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}
		// Drain any pending coalesced deltas before closing connections.
		statusCoalescer.stop();

		// Close all connections
		for (const [, companyConns] of this.connections) {
			for (const conn of companyConns) {
				this.closeConnection(conn);
			}
		}
		this.connections.clear();
		appLogger.info('[SSE] All connections closed');
	}

	/** Get total active connections. */
	get connectionCount(): number {
		let t = 0;
		for (const c of this.connections.values()) t += c.size;
		return t;
	}

	/** Get companies with active connections. */
	get companyCount(): number {
		return this.connections.size;
	}

	/** Whether the heartbeat timer is running. */
	get isHeartbeatRunning(): boolean {
		return this.heartbeatTimer !== null;
	}

	// -------------------------------------------------------------------------
	// Presence (who is connected RIGHT NOW — in-memory, zero storage)
	// -------------------------------------------------------------------------

	/**
	 * Live presence snapshot grouped by user: companies with open connections,
	 * since when (earliest connection), connection count. Auth events keep the
	 * HISTORICAL trail (sse_open/sse_close in auth_events); this is the NOW.
	 */
	getPresenceSnapshot(): {
		userId: string;
		email: string | null;
		companies: string[];
		since: Date;
		connections: number;
	}[] {
		const byUser = new Map<
			string,
			{
				userId: string;
				email: string | null;
				companies: Set<string>;
				since: Date;
				connections: number;
			}
		>();
		for (const [companyId, conns] of this.connections) {
			for (const conn of conns) {
				if (!conn.userId) continue;
				const entry = byUser.get(conn.userId) ?? {
					userId: conn.userId,
					email: conn.email,
					companies: new Set<string>(),
					since: conn.connectedAt,
					connections: 0,
				};
				entry.companies.add(companyId);
				if (conn.connectedAt < entry.since) entry.since = conn.connectedAt;
				entry.connections++;
				byUser.set(conn.userId, entry);
			}
		}
		return [...byUser.values()].map((e) => ({
			userId: e.userId,
			email: e.email,
			companies: [...e.companies].sort(),
			since: e.since,
			connections: e.connections,
		}));
	}
}

// Singleton instance
export const sseEmitter = new SseEmitter();
