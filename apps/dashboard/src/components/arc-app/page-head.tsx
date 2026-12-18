'use client';

import type { ReactNode } from 'react';
import { EmptyState } from '@/components/arc/empty-state/empty-state';
import { Skeleton } from '@/components/arc/skeleton/skeleton';

import s from './app.module.css';
import { Alert, Button } from './primitives';

export function Guard({
	loading,
	error,
	empty,
	emptyTitle = 'Nenhum registro',
	onRetry,
	children,
}: {
	loading?: boolean;
	error?: string | null;
	empty?: boolean;
	emptyTitle?: string;
	onRetry?: () => void;
	children: ReactNode;
}) {
	if (loading)
		return (
			<div aria-busy="true" className={s.loading}>
				<Skeleton lines={6} label="Carregando registros" />
				<Skeleton lines={6} label="Carregando conteúdo" />
			</div>
		);
	if (empty)
		return <EmptyState title={emptyTitle} description="Nada para exibir por aqui ainda." />;
	if (error)
		return (
			<Alert tone="danger" title="Não foi possível concluir a consulta">
				{error}
				{onRetry && (
					<Button variant="secondary" onClick={onRetry}>
						Tentar novamente
					</Button>
				)}
			</Alert>
		);
	return <>{children}</>;
}
