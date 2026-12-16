'use client';

/**
 * ArcPageHead — sticky page header adapted from Arc's page-header block
 * (docs: uiarc.dev/components/blocks/page-header). The page scrolls in the
 * window; the header condenses past 16px (crumbs collapse into the compact
 * title) and reopens near the top. Header classes come from the installed
 * block CSS; the sticky wrapper lives in app.module.css.
 */

import * as TabsPrimitive from '@radix-ui/react-tabs';
import { ChevronRight } from 'lucide-react';
import type { Transition } from 'motion/react';
import { AnimatePresence, LayoutGroup, motion, useReducedMotion } from 'motion/react';
import Link from 'next/link';
import * as React from 'react';
import styles from '@/components/arc/blocks/page-header/page-header.module.css';
import { Tabs } from '@/components/arc/tabs/tabs';
import { invalidateQueries } from '@/lib/cache/query-cache';
import s from './app.module.css';
import { RefreshButton } from './primitives';

export interface Crumb {
	label: string;
	href?: string;
}

export interface HeadTab {
	value: string;
	label: string;
	count?: number;
}

const CONDENSE_AT = 16;
const EXPAND_AT = 4;

const blur = (px: number) => `blur(${px}px)`;
const shown = { opacity: 1, y: 0, scale: 1, filter: blur(0) };

export function ArcPageHead({
	title,
	description,
	crumbs,
	actions,
	meta,
	tabs,
	tabValue,
	onTabChange,
	children,
}: {
	title: string;
	description?: string;
	crumbs?: Crumb[];
	actions?: React.ReactNode;
	meta?: React.ReactNode;
	tabs?: HeadTab[];
	tabValue?: string;
	onTabChange?: (value: string) => void;
	children?: React.ReactNode;
}) {
	const id = React.useId();
	const reduce = useReducedMotion() ?? false;
	const titleRef = React.useRef<HTMLHeadingElement>(null);
	const [condensed, setCondensed] = React.useState(false);

	React.useEffect(() => {
		const onScroll = () =>
			setCondensed((current) =>
				current ? window.scrollY > EXPAND_AT : window.scrollY > CONDENSE_AT,
			);
		window.addEventListener('scroll', onScroll, { passive: true });
		return () => window.removeEventListener('scroll', onScroll);
	}, []);

	async function softRefresh() {
		await new Promise((r) => setTimeout(r, 150));
		invalidateQueries(() => true);
	}

	function backToTop() {
		window.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' });
		titleRef.current?.focus({ preventScroll: true });
	}

	const swap = (entering: boolean): Transition =>
		reduce
			? { duration: 0 }
			: {
					opacity: {
						duration: entering ? 0.22 : 0.14,
						ease: [0.32, 0.72, 0, 1],
						delay: entering ? 0.05 : 0,
					},
					filter: { duration: entering ? 0.22 : 0.14, ease: [0.32, 0.72, 0, 1] },
				};

	const header = (
		<div className={s.stickyHead}>
			<header className={styles.header}>
				<div className={styles.bar}>
					<div className={styles.lead}>
						{crumbs && crumbs.length > 0 && (
							<motion.nav
								className={styles.crumbs}
								aria-label="Trilha de navegação"
								inert={condensed}
								initial={false}
								animate={condensed ? { opacity: 0, y: -8, filter: blur(2) } : shown}
								transition={swap(!condensed)}
							>
								<ol>
									{crumbs.map((crumb, i) => {
										const last = i === crumbs.length - 1;
										return (
											<li key={`${crumb.label}-${i}`}>
												{crumb.href && !last ? (
													<Link href={crumb.href}>{crumb.label}</Link>
												) : (
													<span aria-current={last ? 'page' : undefined}>{crumb.label}</span>
												)}
												{!last && <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />}
											</li>
										);
									})}
								</ol>
							</motion.nav>
						)}
						<motion.button
							type="button"
							className={styles.compact}
							inert={!condensed}
							aria-label={`${title}, voltar ao topo`}
							onClick={backToTop}
							initial={false}
							animate={condensed ? shown : { opacity: 0, y: 14, filter: blur(4) }}
							transition={swap(condensed)}
						>
							<span className={styles.compactTitle}>{title}</span>
						</motion.button>
					</div>

					<div className={styles.actions}>
						<RefreshButton onRefresh={softRefresh} />
						{actions}
					</div>
				</div>

				<motion.div
					className={styles.intro}
					initial={false}
					animate={{ height: condensed ? 0 : 'auto' }}
					transition={reduce ? { duration: 0 } : { type: 'spring', stiffness: 320, damping: 34 }}
				>
					<div className={styles.introInner}>
						<motion.div
							className={styles.titleRow}
							initial={false}
							animate={condensed ? { opacity: 0, y: -10, scale: 0.62, filter: blur(2) } : shown}
							transition={swap(!condensed)}
						>
							<h1 ref={titleRef} className={styles.title} tabIndex={-1}>
								{title}
							</h1>
						</motion.div>
						{(description || meta) && (
							<motion.div
								className={styles.details}
								initial={false}
								animate={condensed ? { opacity: 0, y: -6 } : { opacity: 1, y: 0 }}
								transition={swap(!condensed)}
							>
								{description && <p className={styles.description}>{description}</p>}
								{meta && <div className={styles.meta}>{meta}</div>}
							</motion.div>
						)}
					</div>
				</motion.div>

				{tabs && tabValue !== undefined && (
					<LayoutGroup id={id}>
						<TabsPrimitive.List asChild aria-label="Seções da página">
							<motion.div className={styles.tabs}>
								{tabs.map((tab) => (
									<TabsPrimitive.Trigger key={tab.value} value={tab.value} className={styles.tab}>
										<span className={styles.tabLabel}>{tab.label}</span>
										{tab.count !== undefined && <span className={styles.count}>{tab.count}</span>}
										<AnimatePresence initial={false}>
											{tabValue === tab.value && (
												<motion.span
													className={styles.indicator}
													layoutId="indicator"
													transition={
														reduce
															? { duration: 0 }
															: { type: 'spring', stiffness: 400, damping: 34 }
													}
													aria-hidden="true"
												/>
											)}
										</AnimatePresence>
									</TabsPrimitive.Trigger>
								))}
							</motion.div>
						</TabsPrimitive.List>
					</LayoutGroup>
				)}
			</header>
		</div>
	);

	if (!tabs) {
		return (
			<>
				{header}
				{children}
			</>
		);
	}

	// The Arc Tabs wrapper (not a bare TabsPrimitive.Root): TabsContent reads
	// its TabsContext to decide which panel is active — a raw Radix root leaves
	// that context empty and renders every page blank below the header.
	return (
		<Tabs value={tabValue} onValueChange={onTabChange}>
			{header}
			{children}
		</Tabs>
	);
}
