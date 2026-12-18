/**
 * Live sessions — reads the Better Auth `session` table (not expired yet).
 *
 * The data ALREADY exists (Better Auth keeps sessions for 7 days); this only
 * exposes it — zero storage, zero new writes. Joins the user for the email
 * snapshot. Ordered oldest-first (session start).
 */
import { db } from '@common/db';
import { session, user } from '@common/db/schema';
import { and, asc, eq, gt } from 'drizzle-orm';

export interface LiveSessionRow {
	id: string;
	userId: string;
	userEmail: string | null;
	ipAddress: string | null;
	userAgent: string | null;
	createdAt: Date;
	expiresAt: Date;
}

/** Sessions of one user that are alive NOW (expiresAt > now). */
export async function listLiveSessions(userId: string): Promise<LiveSessionRow[]> {
	return db
		.select({
			id: session.id,
			userId: session.userId,
			userEmail: user.email,
			ipAddress: session.ipAddress,
			userAgent: session.userAgent,
			createdAt: session.createdAt,
			expiresAt: session.expiresAt,
		})
		.from(session)
		.leftJoin(user, eq(session.userId, user.id))
		.where(and(eq(session.userId, userId), gt(session.expiresAt, new Date())))
		.orderBy(asc(session.createdAt));
}
