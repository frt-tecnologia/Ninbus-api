/**
 * Audit IP extraction — the ONE sanctioned way to capture an actor IP for
 * audit logs. Behind nginx/ALB the client IP is the LAST hop of
 * x-forwarded-for (the proxy appends; the first entries are client-supplied
 * and spoofable). Falls back to x-real-ip, then null.
 */
export function getAuditIp(request: Request): string | null {
	const forwarded = request.headers.get('x-forwarded-for');
	if (forwarded) {
		const lastHop = forwarded.split(',').pop()?.trim();
		if (lastHop) return lastHop;
	}
	return request.headers.get('x-real-ip')?.trim() || null;
}
