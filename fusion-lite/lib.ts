// Pure helpers for Fusion Lite. No Amp runtime imports, so they are unit-testable with `bun test`.
import type { ThreadMessage } from '@ampcode/plugin'

export const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'persistent'] as const
export type Effort = (typeof EFFORTS)[number]

export interface Tier {
	name: string
	model: string
	/** Reasoning effort; omit to use Amp's default for the model, as a normal thread on it gets. */
	effort?: Effort
	/** What this tier is good for; the decision model reads it when picking a tier. */
	use: string
	/** Indicative speed on a 1–10 scale, with 10 fastest. */
	speed?: number
	/**
	 * Whether this model may challenge the lead's plan. Cognition found pushback helps with strong
	 * sidekicks and hurts with weak ones, which should follow a prescriptive brief and report doubts.
	 */
	pushback: boolean
}

export interface FusionConfig {
	leadModel: string
	leadEffort: Effort
	/** Sidekick tiers, weakest first. The decision model picks one per task and can escalate. */
	tiers: Tier[]
	defaultTier: string
	/** Decision model for routing classifiers (amp.ai.decide), or "none" for rule-based routing. */
	decisionModel: string
	/** Hand the persistent sidekick off to a fresh thread once its context reaches this many tokens. */
	switchContextTokens: number
	/** A sidekick idle this long has lost its prompt cache, so switching its model is free. */
	cacheColdMinutes: number
	reviewerModel: string
	reviewerEffort: Effort
	/** When false, refuse to delegate if a model is not served by a linked subscription. */
	allowPaidFallback: boolean
	/** Max minutes to wait for one sidekick turn before cancelling it. */
	timeoutMinutes: number
	/** Max concurrent sidekick turns per lead thread (writer + read-only scouts). */
	maxParallel: number
	/** Max times the lead may re-delegate the same task label. */
	maxRetries: number
}

export const DEFAULTS: FusionConfig = {
	leadModel: 'openai/gpt-6.3-astra',
	leadEffort: 'high',
	// Latest frontier models only, weakest first. Strengths come from Amp's model guidance and public
	// evaluations (Ramp SWE-Bench v2, Vals Terminal-Bench 4.1, Dec 2026).
	tiers: [
		{ name: 'luna', model: 'openai/gpt-6-luna', speed: 10, use: 'Cheapest and fastest. Only trivial single-step work: one small well-specified edit, a lookup, or running one command and reporting its output. Weak at multi-step terminal work.', pushback: false },
		{ name: 'haiku', model: 'anthropic/claude-haiku-5-5', speed: 9, use: 'Very fast. Codebase search and exploration, reading and summarizing code, small well-defined fixes. Falls behind on long multi-step tasks.', pushback: false },
		{ name: 'terra', model: 'openai/gpt-6.1-terra', speed: 8, use: 'Scoped implementation in a few files, boilerplate, routine refactors, writing tests, running builds, quick checks. Reasons little, so harder multi-file work belongs higher.', pushback: true },
		{ name: 'sonnet', model: 'anthropic/claude-sonnet-5-5', speed: 6, use: 'Everyday features, bug fixes and tests when clearly described; good front-end and UI work; strong on terminal-heavy tasks. Token-hungry.', pushback: true },
		{ name: 'sol', model: 'openai/gpt-6.2-sol', speed: 7, use: 'Large, well-specified implementation across files or modules: ports from a working reference, migrations, refactors and integration with clear tests. Also handles scoped concurrency and performance fixes.', pushback: true },
		{ name: 'astra', model: 'openai/gpt-6.3-astra', speed: 3, use: 'Reserve for deep technical reasoning: infer an unknown failure mechanism, reconcile interacting invariants or derive a novel algorithm. Heavy on quota. File count, many steps or a large port alone do not qualify.', pushback: true },
	],
	defaultTier: 'terra',
	decisionModel: 'typesafe/jev',
	switchContextTokens: 100_000,
	cacheColdMinutes: 5,
	reviewerModel: 'anthropic/claude-opus-5-5',
	reviewerEffort: 'high',
	allowPaidFallback: false,
	timeoutMinutes: 20,
	maxParallel: 3,
	maxRetries: 2,
}

const PREFIX = 'fusionLite.'

/** Read `fusionLite.*` keys from Amp settings, falling back to defaults on missing or invalid values. */
export function resolveConfig(raw: Record<string, unknown> | undefined): { config: FusionConfig; warnings: string[] } {
	const config: FusionConfig = { ...DEFAULTS }
	const warnings: string[] = []
	const nested = raw?.fusionLite
	const get = (key: keyof FusionConfig): unknown =>
		raw?.[PREFIX + key] ?? (nested && typeof nested === 'object' ? (nested as Record<string, unknown>)[key] : undefined)
	for (const key of Object.keys(DEFAULTS) as (keyof FusionConfig)[]) {
		const value = get(key)
		if (value === undefined) continue
		const def = DEFAULTS[key]
		if (key === 'tiers') {
			const ok =
				Array.isArray(value) &&
				value.length > 0 &&
				value.every(
					(t: any) =>
						t && typeof t.name === 'string' && /^[\w-]+$/.test(t.name) && typeof t.model === 'string' && /^[\w.-]+\/[\w.:-]+$/.test(t.model) &&
						(t.effort === undefined || t.effort === 'default' || (EFFORTS as readonly string[]).includes(t.effort)),
				) &&
				new Set(value.map((t: any) => t.name)).size === value.length
			if (ok) config.tiers = value.map((t) => {
				const speed = Number.isInteger(t.speed) && t.speed >= 1 && t.speed <= 10 ? t.speed : undefined
				if (t.speed !== undefined && speed === undefined) warnings.push(`${PREFIX}tiers.${t.name}.speed must be an integer from 1 to 10; ignoring rating`)
				return { name: t.name, model: t.model, effort: (EFFORTS as readonly string[]).includes(t.effort) ? t.effort : undefined, use: typeof t.use === 'string' ? t.use : '', pushback: t.pushback !== false, speed }
			})
			else warnings.push(`${PREFIX}tiers must be a non-empty list of {name, model, effort?, use} with unique names; using defaults`)
		} else if (key === 'defaultTier') {
			if (typeof value === 'string') config.defaultTier = value
			else warnings.push(`${PREFIX}defaultTier must be a tier name; using ${def}`)
		} else if (key === 'decisionModel') {
			if (value === 'none' || (typeof value === 'string' && /^[\w.-]+\/[\w.:-]+$/.test(value))) config.decisionModel = value as string
			else warnings.push(`${PREFIX}decisionModel must be a provider/model ID or "none"; using ${def}`)
		} else if (key.endsWith('Effort')) {
			if (typeof value === 'string' && (EFFORTS as readonly string[]).includes(value)) (config as any)[key] = value
			else warnings.push(`${PREFIX}${key}: "${value}" is not a reasoning effort; using ${def}`)
		} else if (key.endsWith('Model')) {
			if (typeof value === 'string' && /^[\w.-]+\/[\w.:-]+$/.test(value)) (config as any)[key] = value
			else warnings.push(`${PREFIX}${key}: "${value}" is not a provider/model ID; using ${def}`)
		} else if (typeof def === 'boolean') {
			if (typeof value === 'boolean') (config as any)[key] = value
			else warnings.push(`${PREFIX}${key} must be true or false; using ${def}`)
		} else if (typeof def === 'number') {
			if (typeof value === 'number' && Number.isFinite(value) && value > 0) (config as any)[key] = value
			else warnings.push(`${PREFIX}${key} must be a positive number; using ${def}`)
		}
	}
	if (!config.tiers.some((t) => t.name === config.defaultTier)) {
		warnings.push(`${PREFIX}defaultTier "${config.defaultTier}" is not a tier name; using ${config.tiers[0]!.name}`)
		config.defaultTier = config.tiers.some((t) => t.name === DEFAULTS.defaultTier) ? DEFAULTS.defaultTier : config.tiers[0]!.name
	}
	return { config, warnings }
}

export const tierIndex = (tiers: Tier[], name: string) => tiers.findIndex((t) => t.name === name)

/** The available tier closest to `want`, preferring stronger ones on a tie; undefined when none is available. */
export function nearestAvailable(tiers: Tier[], available: Set<string>, want: string): string | undefined {
	const at = Math.max(0, tierIndex(tiers, want))
	for (let d = 0; d < tiers.length; d++) {
		for (const i of [at + d, at - d]) if (tiers[i] && available.has(tiers[i]!.name)) return tiers[i]!.name
	}
	return undefined
}

/** The weakest available tier stronger than `name`, skipping unavailable ones. */
export function nextAvailableAbove(tiers: Tier[], available: Set<string>, name: string): Tier | undefined {
	return tiers.slice(tierIndex(tiers, name) + 1).find((t) => available.has(t.name))
}

export interface SidekickState {
	tier: string
	contextTokens: number
	lastActiveAt: number
}

export type SwitchPlan = { action: 'new' | 'reuse' | 'handoff'; tier: string; reason: string }

/**
 * Decide whether the persistent sidekick keeps its thread or hands off to a fresh one.
 * A handoff loses the prompt cache, so do it only when that is free (cache already cold, or the
 * context is due for compaction) or worth it (escalating to a stronger tier).
 */
export function planSwitch(
	cur: SidekickState | undefined,
	want: string,
	tiers: Tier[],
	now: number,
	cfg: Pick<FusionConfig, 'switchContextTokens' | 'cacheColdMinutes'>,
): SwitchPlan {
	if (!cur || tierIndex(tiers, cur.tier) < 0) return { action: 'new', tier: want, reason: 'no sidekick yet' }
	const cold = now - cur.lastActiveAt >= cfg.cacheColdMinutes * 60_000
	const big = cur.contextTokens >= cfg.switchContextTokens
	const up = tierIndex(tiers, want) > tierIndex(tiers, cur.tier)
	if (up) return { action: 'handoff', tier: want, reason: `moving up ${cur.tier} → ${want}` }
	if (big) return { action: 'handoff', tier: want, reason: `context ${Math.round(cur.contextTokens / 1000)}k ≥ ${Math.round(cfg.switchContextTokens / 1000)}k, compacting${want !== cur.tier ? ` and switching to ${want}` : ''}` }
	if (want !== cur.tier && cold) return { action: 'handoff', tier: want, reason: `cache cold, switching ${cur.tier} → ${want} for free` }
	if (want !== cur.tier) return { action: 'reuse', tier: cur.tier, reason: `staying on ${cur.tier}: downgrade to ${want} waits until its cache is cold` }
	return { action: 'reuse', tier: cur.tier, reason: 'warm cache' }
}

export type Verdict = 'accept' | 'escalate' | 'reclaim'

/** Rule-based verdict, used when the decision model is off or fails. */
export function ruleVerdict(status: ReportStatus): Verdict {
	if (status === 'done') return 'accept'
	if (status === 'needs_decision') return 'reclaim'
	return 'escalate'
}

export interface DelegateInput {
	task: string
	label?: string
	files?: string[]
	constraints?: string
	acceptance?: string[]
	readOnly?: boolean
}

/** The brief the lead's request becomes. Keeps the sidekick's reply short and machine-checkable. */
export function buildBrief(input: DelegateInput): string {
	const parts = [`## Task${input.label ? ` (${input.label})` : ''}\n${input.task.trim()}`]
	if (input.files?.length) parts.push(`## Relevant files\n${input.files.map((f) => `- ${f}`).join('\n')}`)
	if (input.constraints?.trim()) parts.push(`## Constraints\n${input.constraints.trim()}`)
	if (input.acceptance?.length) parts.push(`## Acceptance criteria\n${input.acceptance.map((a) => `- ${a}`).join('\n')}`)
	if (input.readOnly) parts.push('## Mode\nRead-only investigation. Do not edit, create, or delete files.')
	return parts.join('\n\n')
}

export type ReportStatus = 'done' | 'partial' | 'blocked' | 'needs_decision' | 'unknown'

export interface SidekickReport {
	status: ReportStatus
	escalation: string | null
	text: string
}

/** Parse the `STATUS:` / `ESCALATION:` lines the sidekick is instructed to end with. */
export function parseReport(text: string): SidekickReport {
	const status = /^\s*STATUS:\s*(done|partial|blocked|needs_decision)\b/im.exec(text)?.[1]?.toLowerCase() as
		| ReportStatus
		| undefined
	const esc = /^\s*ESCALATION:\s*(.+)$/im.exec(text)?.[1]?.trim() ?? null
	return {
		status: status ?? 'unknown',
		escalation: esc && !/^(none|n\/a|-)\.?$/i.test(esc) ? esc : null,
		text,
	}
}

export interface Usage {
	inputTokens: number
	outputTokens: number
	cacheCreationInputTokens: number
	cacheReadInputTokens: number
	inferences: number
	models: string[]
}

export function sumUsage(
	usages: ({ model?: string; inputTokens: number; outputTokens: number; cacheCreationInputTokens: number | null; cacheReadInputTokens: number | null } | undefined)[],
): Usage {
	const total: Usage = { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, inferences: 0, models: [] }
	for (const u of usages) {
		if (!u) continue
		total.inferences++
		total.inputTokens += u.inputTokens
		total.outputTokens += u.outputTokens
		total.cacheCreationInputTokens += u.cacheCreationInputTokens ?? 0
		total.cacheReadInputTokens += u.cacheReadInputTokens ?? 0
		if (u.model && !total.models.includes(u.model)) total.models.push(u.model)
	}
	return total
}

/** Connection types that bill a flat subscription rather than per token. */
export const SUBSCRIPTION_TYPES = new Set([
	'model_provider_claude_sub',
	'model_provider_chatgpt',
	'model_provider_openai_chatgpt',
	'model_provider_github_copilot',
	'model_provider_xai_grok',
	'model_provider_google_ai_ultra',
	'model_provider_cursor_sub',
])

export type Billing = 'subscription' | 'own-api-key' | 'amp-credits' | 'unknown'

export interface Routing {
	model: string
	ok: boolean
	billing: Billing
	connection: string | null
	error?: string
}

/** Interpret `amp config model-providers check-access` JSON output. */
export function parseRouting(model: string, stdout: string): Routing {
	let data: any
	try {
		data = JSON.parse(stdout.slice(stdout.indexOf('{')))
	} catch {
		return { model, ok: false, billing: 'unknown', connection: null, error: stdout.trim().slice(0, 300) || 'no output' }
	}
	const r = data?.modelRouting
	const ok = data?.ok === true
	if (r?.kind === 'model-provider') {
		const type = String(r.connectionType ?? '')
		return {
			model,
			ok,
			billing: SUBSCRIPTION_TYPES.has(type) ? 'subscription' : 'own-api-key',
			connection: `${r.modelProviderName ?? '?'} (${type})`,
			error: ok ? undefined : JSON.stringify(data?.error ?? data).slice(0, 300),
		}
	}
	return {
		model,
		ok,
		billing: r ? 'amp-credits' : 'unknown',
		connection: r ? 'Amp' : null,
		error: ok ? undefined : JSON.stringify(data?.error ?? data).slice(0, 300),
	}
}

/** Amp usage is advisory. Only skip a provider when every reported subscription is out. */
export function exhaustedProviders(usage: string, now = Date.now()): Set<string> {
	const exhausted = new Set<string>()
	for (const [name, provider] of [['Claude', 'anthropic'], ['ChatGPT', 'openai']] as const) {
		const lines = usage.split('\n').filter(line => line.startsWith(`**${name} Subscription`))
		if (lines.length && lines.every(line => [...line.matchAll(/\b0% remaining, resets [^;]*?\(([^)]+)\)/g)].some(m => Date.parse(m[1]!) > now))) {
			exhausted.add(provider)
		}
	}
	return exhausted
}

/** Why delegation must stop, or null when routing is acceptable under the policy. */
export function routingBlocker(r: Routing, allowPaidFallback: boolean): string | null {
	if (!r.ok) return `${r.model} failed the routing check: ${r.error ?? 'unknown error'}`
	if (r.billing === 'subscription' || allowPaidFallback) return null
	return `${r.model} would be billed to ${r.billing === 'amp-credits' ? 'Amp credits' : `${r.connection} (pay per token)`}, not a linked subscription. Link a subscription that serves it, pick another model, or set "allowPaidFallback": true in the plugin's config.json after the user approves paid inference.`
}

export function formatDuration(ms: number): string {
	const s = Math.round(ms / 1000)
	return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`
}

/** Only public status updates and tool names from the current assignment, newest first. */
export function workerProgress(task: string, messages: ThreadMessage[] | null, elapsed: number, url: string): string {
	const plain = (s: string, limit: number) => {
		const line = s.replace(/\s+/g, ' ').trim()
		return (line.length > limit ? line.slice(0, limit) + '…' : line).replace(/[\\`*\[\]<>~|]/g, '\\$&')
	}
	const updates: string[] = []
	const tools = new Set<string>()
	for (const message of messages ?? []) {
		// A reused worker can still have earlier assignments in its last page of messages.
		if (message.role === 'user' && message.content.some(b => b.type === 'text' && b.text.startsWith('[fusion:'))) {
			updates.length = 0
			tools.clear()
		}
		if (message.role !== 'assistant') continue
		for (const b of message.content) {
			if (b.type !== 'tool_use') continue
			if (b.name === 'set_thread_status') {
				const status = b.input.status
				if (typeof status === 'string' && status.trim()) updates.push(plain(status, 120))
			} else {
				tools.add(plain(b.name.replaceAll('_', ' '), 45))
			}
		}
	}
	const activity = updates.length ? updates.slice(-3).reverse().map(s => `- ${s}`).join('\n')
		: tools.size ? `Tools used: ${[...tools].slice(-3).join(', ')}`
		: messages ? 'Waiting for the first update.' : 'Recent activity is unavailable.'
	return `**Task** · ${plain(task, 240)}\n\n**Recent activity** · ${formatDuration(elapsed)} elapsed\n\n${activity}\n\n[Open full thread](${url})`
}

export function formatUsage(u: Usage): string {
	const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n))
	return `${u.inferences} inferences, in ${k(u.inputTokens)} + cache-write ${k(u.cacheCreationInputTokens)} + cache-read ${k(u.cacheReadInputTokens)}, out ${k(u.outputTokens)}`
}

// ---- Learning from outcomes --------------------------------------------------------------------

export type Outcome = 'success' | 'partial' | 'failed'
/** Credit assignment: was the routed model the right strength for the task? */
export type TierFit = 'too_weak' | 'right' | 'overkill'

export interface Example {
	/** The delegation's marker ID: 8 hex digits, also in the sidekick thread's brief. */
	key: string
	tier: string
	model: string
	outcome: Outcome
	fit: TierFit
	/** The user corrected or redirected the result in their next message. */
	steered: boolean
	brief: string
	at: string
}

const STOP = new Set('the and for with this that from into only when then than not are was were has have but all any can you your its use add run make file files test tests task'.split(' '))
export const tokens = (s: string) => new Set((s.toLowerCase().match(/[a-z0-9_.]{3,}/g) ?? []).filter((w) => !STOP.has(w)))

/** Jaccard similarity of two token sets. */
export function similarity(a: Set<string>, b: Set<string>): number {
	if (!a.size || !b.size) return 0
	let both = 0
	for (const w of a) if (b.has(w)) both++
	return both / (a.size + b.size - both)
}

/** The past examples most similar to a new brief: the precedents the router shows the decision model. */
export function precedents(brief: string, data: Example[], k = 5, min = 0.08): (Example & { similarity: number })[] {
	const t = tokens(brief)
	return data
		.map((e) => ({ ...e, similarity: similarity(t, tokens(e.brief)) }))
		.filter((e) => e.similarity >= min)
		.sort((a, b) => b.similarity - a.similarity)
		.slice(0, k)
}

/** Rule-based credit assignment, used when the decision model is off or fails. */
export function ruleCredit(p: { status: ReportStatus; verdict: string; escalated: boolean; leadRedid: boolean }): { outcome: Outcome; fit: TierFit } {
	if (p.escalated || /reclaim/.test(p.verdict)) return { outcome: 'failed', fit: 'too_weak' }
	if (p.leadRedid) return { outcome: 'partial', fit: 'too_weak' }
	if (p.status === 'done') return { outcome: 'success', fit: 'right' }
	return { outcome: 'partial', fit: 'too_weak' }
}

/** Outcome counts per tier, for fusion_status. */
export function tierStats(data: Example[]): Record<string, Record<Outcome | TierFit | 'steered' | 'n', number>> {
	const out: Record<string, Record<string, number>> = {}
	for (const e of data) {
		const r = (out[e.tier] ??= { n: 0, success: 0, partial: 0, failed: 0, too_weak: 0, right: 0, overkill: 0, steered: 0 })
		r.n!++
		r[e.outcome]!++
		r[e.fit]!++
		if (e.steered) r.steered!++
	}
	return out as any
}
