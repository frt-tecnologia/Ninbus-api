'use client';
/**
 * Forms — the reference's forms, wired to REAL endpoints. Every submit path
 * awaits the server; success is only shown after confirmation.
 *
 * - CompanyForm      → companyService.create {name, ownerEmail}
 * - GroupForm        → POST /companies/:id/categories
 * - RegisterForm     → provision (+ claim + group when chosen)
 * - AssignForm       → claim by serial (cross-company) + assignCategories
 * - MemberForm       → memberService.add {email, role}
 * - ReleaseForm      → POST /admin/firmware (single multipart upload on publish)
 * - RolloutForm      → firmwareService.deploy(deviceIds, type, releaseId)
 */
import { Link2, Rocket, Send, Upload } from 'lucide-react';
import Link from 'next/link';
import { type FormEvent, useState } from 'react';
import { toast } from 'sonner';
import { Checkbox } from '@/components/arc/checkbox/checkbox';
import { FileDropzone } from '@/components/arc/file-dropzone/file-dropzone';
import { Input } from '@/components/arc/input/input';
import { MorphSelect } from '@/components/arc/morph-select/morph-select';
import { PasswordField } from '@/components/arc/password-field/password-field';
import { RadioGroup } from '@/components/arc/radio-group/radio-group';
import { SearchField } from '@/components/arc/search-field/search-field';
import {
	categoryService,
	companyService,
	deviceService,
	firmwareService,
	memberService,
} from '@/lib/api';
import type { Company, Device, FirmwareArtifactType, FirmwareRelease } from '@/types/domain';
import s from './app.module.css';
import { DeviceTreeTable } from './device-tree';
import { Alert, Button, kindOptions, roleOptions, SafeAction } from './primitives';

// ── shared bits ────────────────────────────────────────────────────────

function CompanyPicker({
	companies,
	value,
	onChange,
}: {
	companies: Company[];
	value: string;
	onChange: (v: string) => void;
}) {
	return (
		<MorphSelect
			label="Empresa"
			value={value || null}
			onValueChange={onChange}
			searchable
			searchPlaceholder="Pesquisar empresa"
			placeholder="Escolha a empresa"
			items={companies
				.filter((c) => c.status === 'active')
				.map((c) => ({ value: c.id, label: c.name, meta: `${c.deviceCount} dispositivos` }))}
		/>
	);
}

function Feedback({ error, success }: { error: string; success: string }) {
	return (
		<>
			{error && <Alert tone="danger" title={error} />}
			{success && <Alert tone="success" title={success} />}
		</>
	);
}

const _required = (v: string) => (v.trim() ? null : 'O nome não pode ficar vazio.');

function emitDataChanged() {
	import('@/lib/data-events').then(({ notifyDataChanged }) => notifyDataChanged());
}

// ── company ────────────────────────────────────────────────────────────

export function CompanyForm({ done }: { done: () => void }) {
	const [name, setName] = useState('');
	const [ownerEmail, setOwnerEmail] = useState('');
	const [error, setError] = useState('');
	const [success, setSuccess] = useState('');
	const [saving, setSaving] = useState(false);

	async function submit(e: FormEvent) {
		e.preventDefault();
		setError('');
		setSaving(true);
		try {
			await companyService.create({
				name: name.trim(),
				ownerEmail: ownerEmail.trim().toLowerCase(),
			});
			setSuccess(
				'Empresa criada e convite de proprietário registrado. O acesso é ativado no primeiro acesso do e-mail.',
			);
			emitDataChanged();
		} catch (err) {
			setError(err instanceof Error ? err.message : 'Falha ao criar a empresa.');
		} finally {
			setSaving(false);
		}
	}

	return (
		<form className={s.formStack} onSubmit={submit}>
			<Input
				label="Nome da empresa"
				required
				value={name}
				onChange={(e) => setName(e.target.value)}
			/>
			<Input
				label="E-mail do proprietário"
				type="email"
				required
				value={ownerEmail}
				onChange={(e) => setOwnerEmail(e.target.value)}
				description="Recebe o papel de proprietário. Se a conta não existir, o vínculo fica pendente até o cadastro."
			/>
			<Button type="submit" loading={saving} disabled={!!success}>
				Criar empresa
			</Button>
			<Feedback error={error} success={success} />
			{success && (
				<Button variant="secondary" type="button" onClick={done}>
					Concluir
				</Button>
			)}
		</form>
	);
}

// ── group ──────────────────────────────────────────────────────────────

export function GroupForm({
	companies,
	companyId: initialCompany,
	done,
}: {
	companies: Company[];
	companyId?: string;
	done: () => void;
}) {
	const [company, setCompany] = useState(initialCompany ?? '');
	const [name, setName] = useState('');
	const [description, setDescription] = useState('');
	const [type, setType] = useState('bus_line');
	const [error, setError] = useState('');
	const [success, setSuccess] = useState('');
	const [saving, setSaving] = useState(false);

	async function submit(e: FormEvent) {
		e.preventDefault();
		setError('');
		setSaving(true);
		try {
			const { http } = await import('@/lib/api');
			await http.post(`/companies/${company}/categories`, {
				name: name.trim(),
				type,
				...(description.trim() ? { description: description.trim() } : {}),
			});
			setSuccess('Grupo criado.');
			emitDataChanged();
		} catch (err) {
			setError(err instanceof Error ? err.message : 'Falha ao criar o grupo.');
		} finally {
			setSaving(false);
		}
	}

	return (
		<form className={s.formStack} onSubmit={submit}>
			<CompanyPicker companies={companies} value={company} onChange={setCompany} />
			<Input
				label="Nome do grupo"
				required
				value={name}
				onChange={(e) => setName(e.target.value)}
			/>
			<Input
				label="Descrição"
				value={description}
				onChange={(e) => setDescription(e.target.value)}
				placeholder="Explique o propósito e a responsabilidade"
			/>
			<RadioGroup
				label="Tipo do grupo"
				value={type}
				onValueChange={setType}
				options={[
					{ value: 'bus_line', label: 'Linha de ônibus' },
					{ value: 'garage', label: 'Garagem' },
					{ value: 'region', label: 'Região' },
					{ value: 'custom', label: 'Personalizado' },
				]}
			/>
			<Button type="submit" loading={saving} disabled={!!success || !company}>
				Criar grupo
			</Button>
			<Feedback error={error} success={success} />
			{success && (
				<Button variant="secondary" type="button" onClick={done}>
					Concluir
				</Button>
			)}
		</form>
	);
}

// ── register device (provision + optional claim/group) ─────────────────

export function RegisterForm({
	companies,
	groupsByCompany,
	companyId: initialCompany,
	done,
}: {
	companies: Company[];
	groupsByCompany: (
		companyId: string,
	) => { id: string; name: string; description: string | null }[];
	companyId?: string;
	done: () => void;
}) {
	const [serial, setSerial] = useState('');
	const [key, setKey] = useState('');
	const [name, setName] = useState('');
	const [company, setCompany] = useState(initialCompany ?? '');
	const [group, setGroup] = useState('');
	const [error, setError] = useState('');
	const [success, setSuccess] = useState('');
	const [saving, setSaving] = useState(false);

	async function submit(e: FormEvent) {
		e.preventDefault();
		setError('');
		setSaving(true);
		try {
			await deviceService.provision({
				serialNumber: serial.trim(),
				deviceKey: key.trim(),
				...(name.trim() ? { name: name.trim() } : {}),
			});
			let note = 'Dispositivo registrado na fábrica.';
			if (company) {
				await deviceService.claim(company, {
					serialNumber: serial.trim(),
					...(name.trim() ? { name: name.trim() } : {}),
				});
				note += ' Vinculado à empresa.';
				if (group) {
					const devices = await deviceService.listByCompany(company);
					const claimed = devices.data.find((d) => d.serialNumber === serial.trim());
					if (claimed) {
						await deviceService.assignCategories(company, claimed.id, [group]);
						note += ' Adicionado ao grupo.';
					}
				}
			}
			setKey('');
			setSuccess(note);
			emitDataChanged();
		} catch (err) {
			setError(err instanceof Error ? err.message : 'Falha ao registrar o dispositivo.');
		} finally {
			setSaving(false);
		}
	}

	return (
		<form className={s.formStack} onSubmit={submit}>
			<Input
				label="Número de série*"
				value={serial}
				onChange={(e) => setSerial(e.target.value)}
				required
				placeholder="ODA-26001001"
			/>
			<PasswordField
				label="Chave de fábrica (device key)*"
				value={key}
				onChange={(e) => setKey(e.target.value)}
				required
				autoComplete="off"
				description="Gravada no firmware do dispositivo. Nunca é armazenada pela API."
				messages={{ showPassword: 'Mostrar chave', hidePassword: 'Ocultar chave' }}
			/>
			<Input
				label="Nome (opcional)"
				value={name}
				onChange={(e) => setName(e.target.value)}
				placeholder="Validador 4101"
			/>
			<CompanyPicker
				companies={companies}
				value={company}
				onChange={(v) => {
					setCompany(v);
					setGroup('');
				}}
			/>
			{company && (
				<MorphSelect
					label="Grupo (opcional)"
					value={group || null}
					onValueChange={setGroup}
					searchable
					items={groupsByCompany(company).map((g) => ({
						value: g.id,
						label: g.name,
						meta: g.description ?? undefined,
					}))}
				/>
			)}
			<Button type="submit" loading={saving} disabled={!!success}>
				Registrar dispositivo
			</Button>
			<Feedback error={error} success={success} />
			{success && (
				<Button variant="secondary" type="button" onClick={done}>
					Concluir
				</Button>
			)}
		</form>
	);
}

// ── assign devices (claim + groups) ────────────────────────────────────

export function AssignForm({
	companies,
	devices,
	groupsByCompany,
	companyId: initialCompany,
	deviceIds: preselected,
	done,
}: {
	companies: Company[];
	devices: Device[];
	groupsByCompany: (
		companyId: string,
	) => { id: string; name: string; description: string | null }[];
	companyId?: string;
	deviceIds?: string[];
	done: () => void;
}) {
	const [company, setCompany] = useState(initialCompany ?? '');
	const [group, setGroup] = useState('');
	// Opened from a company (no table selection): pick the devices here.
	const [picked, setPicked] = useState<string[]>([]);
	const [query, setQuery] = useState('');
	const selected = preselected ?? picked;
	const [error, setError] = useState('');

	const companyName = companies.find((c) => c.id === company)?.name ?? '';
	const groupName = groupsByCompany(company).find((g) => g.id === group)?.name ?? '';
	const q = query.trim().toLowerCase();
	const candidates = preselected
		? []
		: devices
				.filter((d) => d.companyId !== company)
				.filter(
					(d) =>
						!q ||
						[d.name, d.serialNumber, d.serialDisplay].some((v) => v?.toLowerCase().includes(q)),
				)
				// Unassigned first: those are the ones that can be linked right away.
				.sort((a, b) => Number(!!a.companyId) - Number(!!b.companyId))
				.slice(0, 50);
	const nameOf = (id: string | null | undefined) =>
		companies.find((c) => c.id === id)?.name ?? 'outra empresa';

	// A device belongs to one company at a time: the API refuses a claim while
	// another company holds it. Split the batch up front instead of failing
	// halfway, and tell the person how to move those devices.
	const chosen = devices.filter((d) => selected.includes(d.id));
	const blocked = company ? chosen.filter((d) => d.companyId && d.companyId !== company) : [];
	const eligible = chosen.filter((d) => !blocked.includes(d));

	async function assign() {
		setError('');
		const linked: string[] = [];
		try {
			for (const d of eligible) {
				if (d.companyId !== company && d.serialNumber) {
					await deviceService.claim(company, { serialNumber: d.serialNumber, name: d.name });
				}
				linked.push(d.id);
			}
			if (group && linked.length) {
				await categoryService.addMembers(company, group, linked);
			}
			toast.success(
				`${linked.length} ${linked.length === 1 ? 'dispositivo vinculado' : 'dispositivos vinculados'}.`,
			);
			emitDataChanged();
			done();
		} catch (err) {
			if (linked.length) emitDataChanged();
			const reason = assignError(err);
			setError(
				linked.length
					? `${linked.length} de ${eligible.length} vinculados. Parou em um dispositivo: ${reason}`
					: reason,
			);
		}
	}

	return (
		<div className={s.formStack}>
			<CompanyPicker
				companies={companies}
				value={company}
				onChange={(v) => {
					setCompany(v);
					setGroup('');
				}}
			/>
			<MorphSelect
				label="Adicionar ao grupo (opcional)"
				value={group || null}
				onValueChange={setGroup}
				searchable
				placeholder="Somente vincular à empresa"
				items={[
					{ value: '', label: 'Somente empresa' },
					...groupsByCompany(company).map((g) => ({
						value: g.id,
						label: g.name,
						meta: g.description ?? undefined,
					})),
				]}
			/>
			{!preselected && (
				<div className={s.formStack}>
					<Input
						label="Dispositivos"
						placeholder="Buscar por nome ou serial"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
					/>
					<div className={s.pickList}>
						{candidates.length ? (
							candidates.map((d) => (
								<Checkbox
									key={d.id}
									label={d.name || d.serialDisplay || d.serialNumber || d.id}
									description={d.companyId ? `Em ${nameOf(d.companyId)}` : 'Sem empresa'}
									checked={picked.includes(d.id)}
									onCheckedChange={(on) =>
										setPicked((prev) => (on ? [...prev, d.id] : prev.filter((id) => id !== d.id)))
									}
								/>
							))
						) : (
							<p className={s.muted}>Nenhum dispositivo encontrado.</p>
						)}
					</div>
				</div>
			)}
			{blocked.length > 0 && (
				<Alert
					tone="warning"
					title={
						blocked.length === 1
							? '1 dispositivo já pertence a outra empresa'
							: `${blocked.length} dispositivos já pertencem a outra empresa`
					}
				>
					<p>
						Um dispositivo fica em uma empresa por vez. Para mover, abra o dispositivo, use
						Desvincular da empresa e depois vincule aqui. Os demais seguem normalmente.
					</p>
					<ul className={s.blockedList}>
						{blocked.map((d) => (
							<li key={d.id}>
								<span>
									{d.name || d.serialDisplay || d.serialNumber}
									<span className={s.cellSub}>em {nameOf(d.companyId)}</span>
								</span>
								<Link href={`/devices?detail=${d.id}`} className={s.link} onClick={done}>
									Abrir dispositivo
								</Link>
							</li>
						))}
					</ul>
				</Alert>
			)}
			<SafeAction
				label={
					eligible.length === 1
						? 'vincular 1 dispositivo'
						: `vincular ${eligible.length} dispositivos`
				}
				disabled={!company || !eligible.length}
				description={
					company
						? `Destino: ${companyName}${groupName ? `, grupo ${groupName}` : ''}. O grupo é somado aos vínculos que o dispositivo já tem.`
						: 'Escolha a empresa de destino.'
				}
				icon={<Link2 strokeWidth={1.75} />}
				onConfirm={assign}
			/>
			{error && <Alert tone="danger" title={error} />}
		</div>
	);
}

/** Portuguese reason for a failed claim (the API answers in English). */
function assignError(err: unknown): string {
	const message = err instanceof Error ? err.message : '';
	if (/already claimed by another company/i.test(message))
		return 'o dispositivo pertence a outra empresa. Desvincule-o da empresa atual antes de vincular.';
	if (/already in this company/i.test(message)) return 'o dispositivo já está nesta empresa.';
	if (/not found/i.test(message))
		return 'dispositivo não encontrado. Atualize a lista e tente de novo.';
	return message || 'Falha ao vincular dispositivos.';
}

// ── member / invite ────────────────────────────────────────────────────

export function MemberForm({
	companies,
	companyId: initialCompany,
	done,
}: {
	companies: Company[];
	companyId?: string;
	done: () => void;
}) {
	const [company, setCompany] = useState(initialCompany ?? '');
	const [email, setEmail] = useState('');
	const [role, setRole] = useState('operator');
	const [error, setError] = useState('');
	const [success, setSuccess] = useState('');
	const [saving, setSaving] = useState(false);

	async function submit(e: FormEvent) {
		e.preventDefault();
		setError('');
		setSaving(true);
		try {
			await memberService.add(company, { email: email.trim().toLowerCase(), role: role as never });
			setSuccess('Vínculo salvo. Se a conta não existir, o convite fica pendente até o cadastro.');
			emitDataChanged();
		} catch (err) {
			setError(err instanceof Error ? err.message : 'Falha ao adicionar a pessoa.');
		} finally {
			setSaving(false);
		}
	}

	return (
		<form className={s.formStack} onSubmit={submit}>
			<CompanyPicker companies={companies} value={company} onChange={setCompany} />
			<Input
				label="E-mail"
				type="email"
				required
				value={email}
				onChange={(e) => setEmail(e.target.value)}
			/>
			<RadioGroup
				label="Papel na empresa"
				value={role}
				onValueChange={setRole}
				options={roleOptions}
			/>
			<Button type="submit" loading={saving} disabled={!!success || !company}>
				<Send size={17} />
				Adicionar pessoa
			</Button>
			<Feedback error={error} success={success} />
			{success && (
				<Button type="button" variant="secondary" onClick={done}>
					Concluir
				</Button>
			)}
		</form>
	);
}

// ── release upload (single multipart POST on publish) ──────────────────

/**
 * Release types the factory endpoint accepts (POST /admin/firmware).
 * configuration-nfx is company-scoped operational data — the API's
 * UploadFirmwareBodySchema rejects it, so this radio must not offer it.
 */
const releaseKindOptions = kindOptions.filter(
	(option) => option.value === 'firmware-ninbus' || option.value === 'firmware-controller',
);

/**
 * Accepted file extensions per release type — mirrors the API contract:
 * firmware-ninbus takes ONLY the canonical v4 .tar (signed NPM manifest from
 * ota_pack.py; the server validates structure, counter and version);
 * firmware-controller also accepts a raw .fir (packaged server-side).
 */
const RELEASE_ACCEPT: Record<FirmwareArtifactType, string> = {
	'firmware-ninbus': '.tar',
	'firmware-controller': '.tar,.fir',
};

export function ReleaseForm({ done }: { done: () => void }) {
	const [name, setName] = useState('');
	const [version, setVersion] = useState('');
	const [description, setDescription] = useState('');
	const [type, setType] = useState<FirmwareArtifactType>('firmware-ninbus');
	const [selection, setSelection] = useState<File[]>([]);

	const accept = RELEASE_ACCEPT[type];
	const file = selection[0];
	const fileMatchesType =
		!!file && accept.split(',').some((ext) => file.name.toLowerCase().endsWith(ext.trim()));
	const valid = fileMatchesType && !!name.trim() && /^\d+\.\d+\.\d+([-.][\w.]+)?$/.test(version);

	async function publish() {
		if (!file) throw new Error('Selecione o arquivo da release.');
		await firmwareService.upload({
			file,
			name: name.trim(),
			version: version.trim(),
			artifactType: type,
			...(description.trim() ? { description: description.trim() } : {}),
		});
		emitDataChanged();
	}

	return (
		<div className={s.formStack}>
			<Input
				label="Nome da release"
				value={name}
				onChange={(e) => setName(e.target.value)}
				placeholder="Ninbus 4.0.1"
			/>
			<Input
				label="Versão"
				value={version}
				onChange={(e) => setVersion(e.target.value)}
				placeholder="4.0.1"
				description={
					type === 'firmware-ninbus'
						? 'Use major.minor.patch, igual à versão assinada no manifesto do .tar (ex.: 4.0.1).'
						: 'Use major.minor.patch, por exemplo 4.0.1.'
				}
			/>
			<Input
				label="Descrição (opcional)"
				value={description}
				onChange={(e) => setDescription(e.target.value)}
			/>
			<RadioGroup
				label="Tipo de arquivo"
				options={releaseKindOptions}
				value={type}
				onValueChange={(value) => setType(value as FirmwareArtifactType)}
			/>
			<FileDropzone
				label="Arquivo da release"
				description="Arraste um arquivo ou escolha no dispositivo"
				accept={accept}
				multiple={false}
				maxFiles={1}
				maxSize={50 * 1024 * 1024}
				onFilesChange={setSelection}
				listPlacement="inside"
				note={
					type === 'firmware-ninbus'
						? '.tar canônico v4 (ota_pack.py) · até 50 MB · manifesto assinado validado pelo servidor'
						: '.tar canônico ou .fir cru · até 50 MB · empacotado pelo servidor'
				}
				dropLabel="Solte para enviar"
			/>
			<p role="status" className={s.footnote}>
				{file && !fileMatchesType
					? `${file.name} não é aceito para este tipo. Use ${accept}.`
					: 'O upload acontece ao publicar a release. Remova a linha para trocar o arquivo.'}
			</p>
			<SafeAction
				label="publicar release"
				icon={<Upload strokeWidth={1.75} />}
				disabled={!valid}
				description="Publica no catálogo. A instalação é iniciada separadamente."
				onConfirm={publish}
			/>
			<Button variant="ghost" onClick={done}>
				Fechar
			</Button>
		</div>
	);
}

// ── atualização (real deploy) ──────────────────────────────────────────────

export function RolloutForm({
	companies,
	releases,
	devices,
	releaseId: initialRelease,
	companyId: initialCompany,
	done,
}: {
	companies: Company[];
	releases: FirmwareRelease[];
	devices: Device[];
	releaseId?: string;
	companyId?: string;
	done: () => void;
}) {
	const [company, setCompany] = useState(initialCompany ?? '');
	const [release, setRelease] = useState(initialRelease ?? '');
	const [selected, setSelected] = useState<string[]>([]);
	const [query, setQuery] = useState('');
	const r = releases.find((x) => x.id === release);

	/**
	 * Pilot channel: when the form opens preset to a DRAFT releaseId (from the
	 * release detail), include that draft in the picker — the generic path stays
	 * published-only so drafts are never deployed by accident. The backend
	 * treats draft + releaseId as the pilot channel (deploy-trigger: "PILOT:
	 * draft ... NOT published; companies will not see it").
	 */
	const pilotDraft = initialRelease
		? releases.find((x) => x.id === initialRelease && x.status === 'draft')
		: undefined;
	const pickableReleases = pilotDraft
		? [pilotDraft, ...releases.filter((x) => x.status === 'published')]
		: releases.filter((x) => x.status === 'published');

	// Every accepted device of the company — no page cap: the tree lists them
	// all and the company row's checkbox selects the whole fleet at once.
	const targets = devices.filter((d) => d.companyId === company && d.status === 'accepted');

	async function deploy() {
		if (!r) throw new Error('Selecione uma release.');
		const result = await firmwareService.deploy(selected, r.artifactType, r.id);
		toast.success(result.message || 'Deploy iniciado.');
		emitDataChanged();
	}

	return (
		<div className={s.formStack}>
			<CompanyPicker
				companies={companies}
				value={company}
				onChange={(v) => {
					setCompany(v);
					setSelected([]);
					setQuery('');
				}}
			/>
			<MorphSelect
				label="Release"
				value={release || null}
				onValueChange={setRelease}
				searchable
				items={pickableReleases.map((x) => ({
					value: x.id,
					label: `${x.name} · ${x.version}${x.status === 'draft' ? ' · rascunho (piloto)' : ''}`,
					meta: kindOptions.find((k) => k.value === x.artifactType)?.label,
				}))}
			/>
			{company && (
				<div className={s.formStack}>
					<SearchField
						label="Dispositivos alvo"
						placeholder="Pesquisar por nome, serial, conexão, firmware…"
						value={query}
						onValueChange={setQuery}
					/>
					<p className={s.muted}>
						{selected.length} de {targets.length} selecionado(s)
					</p>
					<DeviceTreeTable
						label="Dispositivos alvo"
						devices={targets}
						companies={companies}
						query={query}
						paginate={false}
						maxHeight={480}
						selection={selected}
						onSelectionChange={setSelected}
						emptyState="Nenhum dispositivo aceito nesta empresa"
					/>
				</div>
			)}
			<SafeAction
				label="criar deploy"
				icon={<Rocket strokeWidth={1.75} />}
				disabled={!r || !company || !selected.length}
				description={`${selected.length} dispositivo(s) receberão ${r?.name ?? 'a release selecionada'}.${r?.status === 'draft' ? ' Release em rascunho: as empresas só veem depois de publicada.' : ''} ${r?.artifactType === 'firmware-ninbus' ? 'Firmware Ninbus reinicia o equipamento. ' : ''}A atualização é criada no serviço de distribuição e entregue no próximo contato do dispositivo.`}
				onConfirm={deploy}
			/>
			<Button variant="ghost" onClick={done}>
				Fechar
			</Button>
		</div>
	);
}
