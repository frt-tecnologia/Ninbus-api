'use client';
/**
 * Forgot password — Arc auth surface asking ONLY for the e-mail.
 *
 * Posts to Better Auth's POST /api/auth/request-password-reset (via the
 * same-origin proxy). The endpoint is neutral: it returns 200 even for
 * unknown e-mails, so the UI never reveals whether an account exists.
 * The REAL reset form lives behind the token link sent by e-mail
 * (/auth/reset-password?token=...).
 */
import Image from 'next/image';
import Link from 'next/link';
import { type FormEvent, type ReactNode, useState } from 'react';
import { Alert } from '@/components/arc/alert/alert';
import { Button } from '@/components/arc/button/button';
import { Input } from '@/components/arc/input/input';
import s from '@/components/arc-app/app.module.css';
import { http } from '@/lib/api';
import { ROUTES } from '@/lib/routes';

export const dynamic = 'force-dynamic';

/** Reset form path including the Next basePath — used as the e-mail link
 *  destination fallback (buildAppDeepLink on the API rewrites it to the
 *  configured APP_DEEP_LINK_BASE/FRONTEND_URL when set). */
const RESET_PATH = `/console${ROUTES.resetPassword}`;

export default function ForgotPasswordPage() {
	return <ForgotForm />;
}

function ForgotShell({ children }: { children: ReactNode }) {
	// Mesmo shell das outras telas de auth: viewport centralizado, rolagem
	// só quando necessário (teclado mobile) e min-h-dvh sem salto.
	return (
		<div className="min-h-dvh w-full flex items-center justify-center px-4 py-8 sm:py-12">
			<div className={s.auth}>
				<div className="flex justify-center">
					<div className="inline-flex items-center justify-center rounded-2xl bg-white px-4 py-2.5 shadow-sm ring-1 ring-black/5">
						<Image
							src="/console/brand/ninbus-logo.png"
							alt="Ninbus"
							width={92}
							height={42}
							priority
							unoptimized
							className="h-auto w-[92px]"
						/>
					</div>
				</div>

				<h1 className="mt-6">Esqueci minha senha</h1>
				<p className={s.muted}>Informe seu e-mail e enviaremos um link de redefinição.</p>
				{children}
			</div>
		</div>
	);
}

function ForgotForm() {
	const [email, setEmail] = useState('');
	const [loading, setLoading] = useState(false);
	const [sent, setSent] = useState(false);
	const [error, setError] = useState<string | null>(null);

	async function handleSubmit(e: FormEvent) {
		e.preventDefault();
		if (loading) return;
		setError(null);

		if (!email.includes('@')) {
			setError('Informe um e-mail válido.');
			return;
		}

		setLoading(true);
		try {
			const redirectTo =
				typeof window !== 'undefined' ? `${window.location.origin}${RESET_PATH}` : RESET_PATH;
			await http.post('/auth/request-password-reset', { email, redirectTo });
			// Neutral on purpose — nunca revela se o e-mail existe.
			setSent(true);
		} catch {
			setError('Não foi possível enviar a solicitação. Tente novamente.');
		} finally {
			setLoading(false);
		}
	}

	if (sent) {
		return (
			<ForgotShell>
				{/* role=status anuncia a confirmação para o leitor de tela. */}
				<div role="status" aria-live="polite" aria-atomic="true">
					<Alert tone="success" title="Solicitação enviada.">
						Se esse e-mail estiver cadastrado, você receberá um link de redefinição em
						instantes.
					</Alert>
				</div>
				<Link href={ROUTES.login} className={s.link}>
					Voltar ao login
				</Link>
			</ForgotShell>
		);
	}

	return (
		<ForgotShell>
			<form onSubmit={handleSubmit} className={s.formStack} autoComplete="on" aria-busy={loading}>
				<Input
					label="E-mail"
					type="email"
					autoComplete="email"
					inputMode="email"
					autoCapitalize="none"
					spellCheck={false}
					required
					autoFocus
					value={email}
					onChange={(e) => setEmail(e.target.value)}
					placeholder="voce@empresa.com"
				/>

				{/* Região viva: o leitor de tela anuncia o erro assim que ele
				    aparece, sem precisar mover o foco. */}
				<div role="alert" aria-live="polite" aria-atomic="true">
					{error && <Alert tone="danger" title={error} />}
				</div>

				<Button type="submit" loading={loading} disabled={loading}>
					Enviar link de redefinição
				</Button>

				<Link href={ROUTES.login} className={s.link}>
					Voltar ao login
				</Link>
			</form>
		</ForgotShell>
	);
}
