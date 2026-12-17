// @amp-agent-mode {"key":"fusion-lite","label":"Fusion Lite"}

import type { Agent, DecisionModel, PluginAPI, PluginThread, Subscription, ThreadID, ThreadMessage } from '@ampcode/plugin'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
	buildBrief,
	type DelegateInput,
	type FusionConfig,
	formatDuration,
	formatUsage,
	parseReport,
	parseRouting,
	planSwitch,
	type ReportStatus,
	resolveConfig,
	ruleVerdict,
	type Tier,
	tierIndex,
	decodeLabel,
	encodeLabel,
	type Example,
	type Outcome,
	precedents,
	ruleCredit,
	tierStats,
	type TierFit,
	nearestAvailable,
	nextAvailableAbove,
	type Usage,
	type Verdict,
	type Routing,
	routingBlocker,
	sumUsage,
} from './lib'

export const description =
	'Fusion Lite: a lead/sidekick coding mode. A frontier lead (Opus 5.5) plans, reviews and accepts; a persistent OpenAI sidekick implements and tests. A Jev decision model picks the sidekick tier per task, escalates on struggle, and switches models at compaction points.'

const LEAD_INSTRUCTIONS = `You are the lead of Fusion Lite, a two-model team. You own intent, architecture, task decomposition, hard debugging, review, disagreements, and final acceptance. A cheaper sidekick model does the bulk work through the fusion_delegate tool.

Delegation policy:
- Do trivial work yourself: answering questions, a one-line fix, reading one or two files. Delegation costs a round trip.
- For substantial tasks, delegate early and by default: bounded implementation, boilerplate, mechanical changes across many files (even hard ones), routine refactors, writing tests, running slow builds and test suites, and straightforward debugging. Then monitor and review instead of redoing the work.
- Keep what the work hinges on: the plan, the interpretation of ambiguity, and any task whose judgment calls are the deliverable (subtle product intent, UX choices). Delegating those cuts cost but loses the intent.
- Keep the exploration that shapes your plan; delegate exploration only to strong models (sol, astra) or once the plan is set.
- Match the brief to the model: for weak models (luna, haiku) be prescriptive (exact files, steps, and checks); strong models can be given the goal and left the details.
- Brief like a capable colleague who has not seen this conversation: objective, constraints, relevant files, and concrete acceptance criteria. Give a short "reason" for every delegation.
- The sidekick keeps its context across calls in this thread. Send follow-ups and corrections to it (same label) instead of redoing its work.
- Only one writing task runs at a time, which prevents overlapping edits. Run independent read-only investigations in parallel with readOnly: true (one fusion_delegate call per question, in the same turn).
- A router picks the sidekick's model tier for each task, may advise you to keep a task yourself, escalates to a stronger tier once on its own when the sidekick struggles, and compacts or switches the sidekick at cheap moments. Set "tier" only to override it, for example after it advised keeping a task you still want delegated.
- When the result says "Router: reclaim", the task needs your judgment: take it back or ask the user; do not resend it unchanged.
- The sidekick may push back or escalate (STATUS: needs_decision / blocked). Resolve the question yourself or ask the user; do not just resend the same brief.
- Do not duplicate work the sidekick reported done. Instead, independently verify what matters: read the diff of important changes and run or inspect the checks behind each acceptance criterion.
- fusion_review and fusion_status are deferred tools: find them with tool_search and call them through code_exec (module "plugins").
- Use fusion_review only for high-risk changes (security, concurrency, migrations, data loss, public APIs). One review per change; do not loop.
- Retries are capped. If a delegation fails, times out, or is refused, say so plainly to the user and either do the work yourself or stop and ask.
- In your final answer, mention which parts the sidekick did and any failures, timeouts, or escalations.`

const SIDEKICK_INSTRUCTIONS = `You are the sidekick in Fusion Lite. A lead model gives you bounded tasks. You have your own context and tools and work in the same checkout as the lead.

- Do exactly the task in the brief. Do not widen scope, refactor unrelated code, or commit, push, or deploy unless the brief says so.
- If the brief is ambiguous, contradicts the code, or rests on a wrong assumption, say so. Do the unambiguous part, then escalate instead of guessing on consequential choices.
- Verify your work: run the relevant build, tests, or commands, and report their actual results. Never claim a check passed that you did not run.
- Do not start a Mac satellite unless the brief asks for one; it would be separate from the lead's Mac.
- Reply concisely for another model, not a human: what you changed (file paths), evidence (commands and key output lines), and anything unresolved. No transcript replay.
- End your reply with exactly these two lines:
STATUS: done | partial | blocked | needs_decision
ESCALATION: <one-sentence question or problem for the lead, or "none">`

const REVIEWER_INSTRUCTIONS = `You are an independent code reviewer from a different model provider than the author. Review as a skeptic. Never edit files. Report concrete defects with file:line, why each is wrong, and the smallest fix. Rank by severity. If you find nothing significant, say so in one line. End with:
VERDICT: approve | changes_requested`

const SIDEKICK_TOOL_EXCLUDES = ['Task', 'create_thread', 'send_thread_message', 'wait_for_threads', 'fusion_*', 'painter']
const READ_ONLY_EXCLUDES = ['edit_file', 'create_file', 'apply_patch', 'undo_edit']

interface LedgerEntry {
	at: string
	lead: ThreadID
	kind: 'delegate' | 'scout' | 'review'
	label: string
	reason: string
	model: string
	effort: string
	thread: ThreadID | null
	outcome: ReportStatus | 'approve' | 'changes_requested' | 'timeout' | 'error' | 'refused' | 'cancelled' | 'kept'
	escalation: string | null
	durationMs: number
	usage: string | null
	attempt: number
	error?: string
	tier?: string
	/** Why this tier: the classifier and its confidence, a lead override, or an earlier escalation. */
	route?: string
	/** What happened to the sidekick thread: reused, new, or handed off (and why). */
	switch?: string
	verdict?: string
}

interface SidekickRecord {
	thread: ThreadID
	tier: string
	model: string
	contextTokens: number
	lastActiveAt: number
}

export default async function (amp: PluginAPI) {
	const cacheDir = amp.system.cacheDirectory
	mkdirSync(cacheDir, { recursive: true })
	const sidekickFile = join(cacheDir, 'sidekicks.json')
	const ledgerFile = join(cacheDir, 'ledger.jsonl')

	let config: FusionConfig
	let configWarnings: string[] = []
	// config.json beside this file travels with the plugin to every machine and orb. Amp settings
	// (fusionLite.* keys) override it where the client exposes them; orbs expose no custom keys.
	const configFile = new URL('./config.json', import.meta.url)
	const loadConfig = async () => {
		let file: Record<string, unknown> = {}
		try {
			file = JSON.parse(readFileSync(configFile, 'utf8'))
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== 'ENOENT') amp.logger.log('config.json unreadable:', err)
		}
		const settings = (await amp.configuration.get().catch(() => ({}))) as Record<string, unknown>
		const resolved = resolveConfig({ fusionLite: file, ...settings })
		config = resolved.config
		configWarnings = resolved.warnings
		for (const w of configWarnings) amp.logger.log('config warning:', w)
	}
	await loadConfig()

	// Keep historical assignments for status and the recursion guard. Only reuse worker handles
	// created in this plugin process: IDs from a previous process may refer to disconnected threads.
	const sidekicks = new Map<ThreadID, SidekickRecord>(
		(() => {
			try {
				return Object.entries(JSON.parse(readFileSync(sidekickFile, 'utf8'))) as [ThreadID, SidekickRecord][]
			} catch {
				return []
			}
		})(),
	)
	const saveSidekicks = () => writeFileSync(sidekickFile, JSON.stringify(Object.fromEntries(sidekicks), null, 2))
	const connectedSidekicks = new Map<ThreadID, PluginThread>()
	const workerThreads = new Set<ThreadID>([...sidekicks.values()].map((s) => s.thread))
	const writerBusy = new Set<ThreadID>()
	const inFlight = new Map<ThreadID, number>()
	const attempts = new Map<string, number>()
	// Lowest tier a task label may use after the router escalated it.
	const minTier = new Map<string, string>()
	// Routing checks expire: a subscription can hit its limit mid-session, and Amp then serves new
	// threads on that model from Amp credits.
	const ROUTING_TTL_MS = 10 * 60_000
	const routingCache = new Map<string, { r: Routing; at: number }>()

	const record = (e: LedgerEntry) => {
		try {
			appendFileSync(ledgerFile, JSON.stringify(e) + '\n')
		} catch (err) {
			amp.logger.log('ledger write failed', err)
		}
		amp.logger.log(`[${e.kind}] ${e.label} -> ${e.outcome} on ${e.model} in ${formatDuration(e.durationMs)}`)
	}

	// ---- Agents and the model-picker mode -------------------------------------------------------

	let modeSub: Subscription | undefined
	let leadAgent: Agent
	const registerMode = () => {
		modeSub?.unsubscribe()
		leadAgent = amp.createAgent({
			name: 'Fusion Lite lead',
			model: config.leadModel as `${string}/${string}`,
			reasoningEffort: config.leadEffort,
			instructions: LEAD_INSTRUCTIONS,
			// Bulk work goes through fusion_delegate; Task and create_thread would spawn more lead-priced agents.
			tools: { exclude: ['Task', 'create_thread'] },
			display: { label: 'Fusion Lite', color: '#0e7490' },
		})
		modeSub = amp.registerAgentMode({
			key: 'fusion-lite',
			description: `Lead ${config.leadModel} (${config.leadEffort}) plans, reviews and accepts; a persistent sidekick (${config.tiers.map((t) => t.model.split('/')[1]).join(' / ')}, routed per task) explores, implements and tests. Use for substantial coding tasks where you want frontier judgment at lower cost.`,
			agent: leadAgent.definition,
		})
	}
	registerMode()

	let lastConfigJSON = JSON.stringify(config!)
	amp.configuration.subscribe(async () => {
		await loadConfig()
		const next = JSON.stringify(config)
		if (next === lastConfigJSON) return
		lastConfigJSON = next
		routingCache.clear()
		registerMode()
		amp.logger.log('Fusion Lite config changed; mode re-registered')
	})

	const sidekickAgent = (tier: Tier, readOnly: boolean) =>
		amp.createAgent({
			name: readOnly ? 'Fusion Lite scout' : 'Fusion Lite sidekick',
			model: tier.model as `${string}/${string}`,
			reasoningEffort: tier.effort,
			instructions: SIDEKICK_INSTRUCTIONS,
			tools: { exclude: readOnly ? [...SIDEKICK_TOOL_EXCLUDES, ...READ_ONLY_EXCLUDES] : SIDEKICK_TOOL_EXCLUDES },
			display: { label: `${readOnly ? 'Fusion scout' : 'Fusion sidekick'} · ${tier.name}`.slice(0, 24), color: '#65a30d' },
		})
	const tierOf = (name: string): Tier => config.tiers.find((t) => t.name === name) ?? config.tiers.find((t) => t.name === config.defaultTier)!

	// ---- Guards -------------------------------------------------------------------------------

	const checkRouting = async (model: string, thread: ThreadID): Promise<Routing> => {
		const cached = routingCache.get(model)
		if (cached && Date.now() - cached.at < ROUTING_TTL_MS) return cached.r
		const res = await amp.$`amp config model-providers check-access --provider-model ${model} --thread ${thread}`
		const routing = parseRouting(model, res.stdout || res.stderr)
		routingCache.set(model, { r: routing, at: Date.now() })
		return routing
	}

	/** Tiers whose model is billed to a subscription right now (or allowed by allowPaidFallback). */
	const availableTiers = async (thread: ThreadID) => {
		const checks = await Promise.all(config.tiers.map(async (t) => [t, routingBlocker(await checkRouting(t.model, thread), config.allowPaidFallback)] as const))
		return {
			avail: new Set(checks.filter(([, b]) => !b).map(([t]) => t.name)),
			blocked: checks.filter(([, b]) => b).map(([t, b]) => `${t.name}: ${b}`),
		}
	}

	const guard = async (ctx: { thread: PluginThread }, models: string[]) => {
		if (workerThreads.has(ctx.thread.id)) {
			throw new Error('Fusion Lite workers cannot delegate further (recursion guard). Do the work yourself.')
		}
		for (const model of models) {
			const blocker = routingBlocker(await checkRouting(model, ctx.thread.id), config.allowPaidFallback)
			if (blocker) throw new Error(`Fusion Lite refused to delegate: ${blocker}`)
		}
	}

	// ---- Running a turn on a worker thread ------------------------------------------------------

	const textOf = (m: ThreadMessage) =>
		m.content.flatMap((b: any) => (b.type === 'text' ? [b.text as string] : [])).join('\n')

	/** Usage of the assistant messages after the user message containing `marker`. */
	/** Also returns the context size of the turn's last inference, which drives compaction. */
	const turnUsage = async (thread: PluginThread, marker: string): Promise<{ usage: Usage; lastContext: number }> => {
		const usages: any[] = []
		const done = () => {
			const last = usages.find(Boolean)
			const lastContext = last ? last.inputTokens + (last.cacheCreationInputTokens ?? 0) + (last.cacheReadInputTokens ?? 0) : 0
			return { usage: sumUsage(usages), lastContext }
		}
		for (let offset = 0; offset < 400; offset += 20) {
			const page = await thread.messages({ full: true, from: 'end', offset, limit: 20 })
			if (!page.length) break
			for (let i = page.length - 1; i >= 0; i--) {
				const m = page[i]!
				if (m.role === 'user' && textOf(m).includes(marker)) return done()
				if (m.role === 'assistant') usages.push(m.usage)
			}
		}
		return done()
	}

	const runTurn = async (thread: PluginThread, brief: string, signal: AbortSignal) => {
		const marker = `[fusion:${crypto.randomUUID().slice(0, 8)}]`
		const onAbort = () => void thread.cancel().catch(() => {})
		signal.addEventListener('abort', onAbort, { once: true })
		try {
			try {
				const [reply] = await Promise.all([
					thread.waitForResponse({ timeoutMs: config.timeoutMinutes * 60_000 }),
					thread.appendUserMessage({ type: 'user-message', content: `${marker}\n${brief}` }),
				])
				const u = await turnUsage(thread, marker).catch(() => null)
				return { key: marker.slice(8, 16), text: textOf(reply), usage: u?.usage ?? null, lastContext: u?.lastContext ?? 0, timedOut: false, error: null }
			} catch (err) {
				const state = await thread.state.get().catch(() => 'unknown')
				const timedOut = state === 'running' || state === 'awaiting-approval'
				if (timedOut) await thread.cancel().catch(() => {})
				const u = await turnUsage(thread, marker).catch(() => null)
				return { key: marker.slice(8, 16), text: '', usage: u?.usage ?? null, lastContext: u?.lastContext ?? 0, timedOut, error: String(err) }
			}
		} finally {
			signal.removeEventListener('abort', onAbort)
		}
	}

	const takeSlot = (lead: ThreadID) => {
		const n = inFlight.get(lead) ?? 0
		if (n >= config.maxParallel) {
			throw new Error(`Fusion Lite: ${n} worker turns already running for this thread (maxParallel ${config.maxParallel}). Wait for them first.`)
		}
		inFlight.set(lead, n + 1)
		return () => inFlight.set(lead, (inFlight.get(lead) ?? 1) - 1)
	}

	// ---- Router: decision-model classifiers (Jev by default) --------------------------------------

	const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s)
	const pct = (p: number) => `${Math.round(p * 100)}%`

	// ---- Learning: outcomes per delegation, stored as labels on the sidekick threads -------------
	// Labels live on Amp's server, so the dataset survives orbs and machines. examples.jsonl is a cache.

	const examplesFile = join(cacheDir, 'examples.jsonl')
	const examples = new Map<string, Example>()
	try {
		for (const line of readFileSync(examplesFile, 'utf8').split('\n')) if (line) { const e = JSON.parse(line) as Example; examples.set(e.key, e) }
	} catch {}
	const saveExample = (e: Example) => {
		examples.set(e.key, e)
		try { appendFileSync(examplesFile, JSON.stringify(e) + '\n') } catch {}
	}
	const scannedThreads = new Set<string>()
	let lastSync = 0
	/** Pull examples labeled in other orbs or machines. At most every 30 minutes. */
	const syncExamples = async (tools: { call(name: string, input: Record<string, unknown>): Promise<unknown> }) => {
		if (Date.now() - lastSync < 30 * 60_000) return
		lastSync = Date.now()
		try {
			const res = (await tools.call('find_thread', { query: 'label:fl-example', limit: 100 })) as { threads?: { id: ThreadID }[] }
			for (const { id } of res.threads ?? []) {
				if (scannedThreads.has(id)) continue
				const t = amp.threads.get(id)
				const found = (await t.labels()).map(decodeLabel).filter((x) => x && !examples.has(x.key))
				if (found.length) {
					const briefs = new Map<string, string>()
					for (let offset = 0; offset < 200 && briefs.size < found.length; offset += 20) {
						const page = await t.messages({ full: true, from: 'start', offset, limit: 20, roles: ['user'] })
						if (!page.length) break
						for (const m of page) { const k = /\[fusion:([0-9a-f]{8})\]/.exec(textOf(m)); if (k) briefs.set(k[1]!, textOf(m)) }
					}
					for (const x of found) saveExample({ ...x!, brief: clip(briefs.get(x!.key) ?? '', 3_000), at: '' })
				}
				scannedThreads.add(id)
			}
		} catch (err) {
			amp.logger.log('example sync failed', err)
		}
	}

	/** Delegations awaiting credit assignment when the lead's turn ends. */
	interface Pending { key: string; tier: string; brief: string; report: string; status: ReportStatus; verdict: string; escalated: boolean; thread: ThreadID }
	const pending = new Map<ThreadID, Pending[]>()
	/** Examples labeled at the end of the lead's last turn, checked for steering on the next user message. */
	const lastTurn = new Map<ThreadID, { examples: Example[]; thread: Map<string, ThreadID>; answer: string }>()

	const writeLabel = async (thread: ThreadID, e: Example) => {
		const label = encodeLabel(e)
		if (!label) return
		try {
			const t = amp.threads.get(thread)
			const keep = (await t.labels()).filter((l) => !l.startsWith(`fl-${e.key}-`))
			const next = [...new Set([...keep, 'fl-example', label])]
			if (next.length <= 20) await t.setLabels(next)
			else amp.logger.log(`label limit reached on ${thread}; example ${e.key} kept locally only`)
		} catch (err) {
			amp.logger.log('label write failed', err)
		}
	}

	/** Credit assignment at the end of the lead's turn: did the routed model get it right? */
	amp.on('agent.end', async (event) => {
		const items = pending.get(event.thread.id)
		if (!items?.length) return
		pending.delete(event.thread.id)
		const answer = [...event.messages].reverse().find((m) => m.role === 'assistant' && textOf(m).trim())
		const answerText = answer ? textOf(answer) : ''
		// Files the lead itself edited this turn: a sign it redid the sidekick's work.
		const leadEdits = amp.helpers
			.toolCallsInMessages(event.messages)
			.flatMap(({ call }) => amp.helpers.filesModifiedByToolCall(call) ?? [])
			.map((u) => amp.helpers.filePathFromURI(u).split('/').pop()!)
		const done: Example[] = []
		const threads = new Map<string, ThreadID>()
		for (const it of items) {
			const leadRedid = leadEdits.some((f) => f && it.report.includes(f))
			let credit = ruleCredit({ status: it.status, verdict: it.verdict, escalated: it.escalated, leadRedid })
			let how = 'rules'
			if (config.decisionModel !== 'none' && event.status === 'done') {
				try {
					const r = await amp.ai.decide({
						threadID: event.thread.id,
						model: config.decisionModel as DecisionModel,
						state: { brief: clip(it.brief, 6_000), model: it.tier, sidekickReport: clip(it.report, 10_000), sidekickStatus: it.status, router: it.verdict, escalatedToStrongerModel: it.escalated, leadEditedFilesTheSidekickTouched: leadRedid, leadFinalAnswer: clip(answerText, 6_000) },
						questions: {
							outcome: { type: 'choice', instructions: 'How well did this delegated sidekick attempt end up serving the task, judging by the report and what the lead did afterwards?', criteria: { success: 'Accepted as is: correct and complete.', partial: 'Useful but the lead had to fix, finish, or redo part of it.', failed: 'Not usable: wrong, abandoned, escalated, or taken back.' } },
							fit: { type: 'choice', instructions: `Was ${it.tier} the right strength of model for this task?`, criteria: { too_weak: 'A stronger model would likely have done it right.', right: 'Right model: it did the job without overpaying.', overkill: 'Trivial for it: a cheaper, weaker model would have done as well.' } },
						},
					})
					if (r.answers.outcome.confidence >= 0.5 && r.answers.fit.confidence >= 0.5) {
						credit = { outcome: r.answers.outcome.choice as Outcome, fit: r.answers.fit.choice as TierFit }
						how = `${r.model} ${pct(r.answers.outcome.confidence)}/${pct(r.answers.fit.confidence)}`
					}
				} catch (err) {
					amp.logger.log('credit assignment failed', err)
				}
			}
			const e: Example = { key: it.key, tier: it.tier, ...credit, steered: false, brief: clip(it.brief, 3_000), at: new Date().toISOString() }
			saveExample(e)
			await writeLabel(it.thread, e)
			threads.set(e.key, it.thread)
			done.push(e)
			amp.logger.log(`credit ${e.key} ${e.tier}: ${e.outcome}/${e.fit} (${how})`)
		}
		lastTurn.set(event.thread.id, { examples: done, thread: threads, answer: answerText })
	})

	/** Steering: if the user's next message corrects the result, the delegations behind it get the blame. */
	amp.on('agent.start', async (event) => {
		const last = lastTurn.get(event.thread.id)
		if (!last) return {}
		lastTurn.delete(event.thread.id)
		if (config.decisionModel === 'none') return {}
		try {
			const r = await amp.ai.noul({
				threadID: event.thread.id,
				model: config.decisionModel as DecisionModel,
				state: { agentAnswer: clip(last.answer, 6_000), userReply: clip(event.message, 4_000) },
				instructions: 'The user reply corrects, rejects, or redirects the work the agent just reported (for example: that is wrong, you missed X, undo that, not what I asked). A follow-up request for new work or a thank-you does not count.',
			})
			if (r.noul >= 0.6) {
				for (const e of last.examples) {
					const s: Example = { ...e, steered: true, outcome: e.outcome === 'success' ? 'partial' : e.outcome }
					saveExample(s)
					await writeLabel(last.thread.get(e.key)!, s)
				}
				amp.logger.log(`steering detected (${pct(r.noul)}); ${last.examples.length} examples marked`)
			}
		} catch (err) {
			amp.logger.log('steering check failed', err)
		}
		return {}
	})

	/** On each brief: the cheapest tier likely to succeed, and whether the lead should keep the task. */
	const classifyBrief = async (lead: ThreadID, brief: string, avail: Set<string>) => {
		const fallback = nearestAvailable(config.tiers, avail, config.defaultTier)!
		const choices = config.tiers.filter((t) => avail.has(t.name))
		if (config.decisionModel === 'none') return { tier: fallback, keep: 0, route: 'default tier (decision model off)' }
		if (choices.length === 1) return { tier: fallback, keep: 0, route: 'only available model' }
		const precs = precedents(brief, [...examples.values()].filter((e) => avail.has(e.tier)))
		try {
			const r = await amp.ai.decide({
				threadID: lead,
				model: config.decisionModel as DecisionModel,
				state: precs.length
					? { brief: clip(brief, 15_000), pastSimilarTasks: precs.map((e) => ({ brief: clip(e.brief, 600), model: e.tier, outcome: e.outcome, modelFit: e.fit, userHadToSteer: e.steered })) }
					: clip(brief, 20_000),
				questions: {
					tier: {
						type: 'choice',
						instructions: 'A frontier lead model is delegating this coding task to a sidekick. Pick the model best suited to complete it correctly on the first try, judging by each model\'s strengths. Models are listed weakest first; when several fit equally well, prefer the earlier (cheaper, faster) one. When past similar tasks are given, learn from them: avoid a model that was too weak for similar work, and step down from one that was overkill.',
						criteria: Object.fromEntries(choices.map((t) => [t.name, t.use || t.model])),
					},
					keep: {
						type: 'noul',
						instructions: 'This task needs frontier-level judgment that a cheaper model should not attempt: unresolved ambiguity in what to build, an architecture or product decision, or subtle reasoning that running code cannot check.',
					},
				},
			})
			return { tier: r.answers.tier.choice, keep: r.answers.keep.noul, route: `${r.model}: ${r.answers.tier.choice} ${pct(r.answers.tier.confidence)}, keep ${pct(r.answers.keep.noul)}${precs.length ? `, ${precs.length} precedents` : ''}` }
		} catch (err) {
			amp.logger.log('brief classifier failed', err)
			return { tier: fallback, keep: 0, route: `default tier (decision failed: ${String(err).slice(0, 120)})` }
		}
	}

	/** On each report: accept it, retry on a stronger tier, or hand the task back to the lead. */
	const judgeReport = async (lead: ThreadID, brief: string, text: string, status: ReportStatus, tier: string, usage: Usage | null, attempt: number) => {
		const rule = ruleVerdict(status)
		if (config.decisionModel === 'none') return { verdict: rule, note: `rules: ${rule}` }
		try {
			const r = await amp.ai.choice({
				threadID: lead,
				model: config.decisionModel as DecisionModel,
				state: { brief: clip(brief, 8_000), report: clip(text, 20_000), status, tier, inferences: usage?.inferences ?? null, outputTokens: usage?.outputTokens ?? null, attempt },
				instructions: 'A cheaper sidekick model just reported on a coding task the lead delegated to it. Decide what happens next.',
				criteria: {
					accept: 'The task is complete with evidence such as test or build output, or the report answers what was asked.',
					escalate: 'The task is well defined but the sidekick fell short: partial work, failing or unrun checks, unverified claims, thrashing, or a misunderstanding a stronger model would avoid.',
					reclaim: 'The task turned out to need frontier judgment (unclear requirements, a design decision, hard reasoning), or the sidekick asked a question only the lead or user can answer.',
				},
			})
			// A low-confidence answer defers to the sidekick's own STATUS.
			const verdict: Verdict = r.confidence >= 0.5 ? r.choice : rule
			return { verdict, note: `${config.decisionModel}: ${r.choice} ${pct(r.confidence)}${verdict !== r.choice ? ` → ${verdict} by rule` : ''}` }
		} catch (err) {
			amp.logger.log('report classifier failed', err)
			return { verdict: rule, note: `rules: ${rule} (decision failed)` }
		}
	}

	/** Plugin-side compaction: the outgoing sidekick summarizes its state for the next one. */
	const handoffSummary = async (from: PluginThread, signal: AbortSignal) => {
		const r = await runTurn(
			from,
			'Your work is moving to a fresh sidekick thread (context compaction or a model switch). Write a handoff for it: tasks so far and their state, files changed, constraints and decisions from the lead, commands that matter, and open problems. Under 400 words. Do no other work. End with STATUS: done and ESCALATION: none.',
			signal,
		)
		return r.error ? null : r.text.replace(/^\s*(STATUS|ESCALATION):.*$/gim, '').trim()
	}

	// ---- Tools ---------------------------------------------------------------------------------

	amp.registerTool({
		name: 'fusion_delegate',
		title: 'Delegate to sidekick',
		defer: false,
		transcriptGroup: { active: 'Sidekick working', complete: 'Sidekick finished' },
		description: `Hand a bounded task to the Fusion Lite sidekick (a cheaper model; fusion_status shows assignments). Writing tasks go to one persistent sidekick thread per lead thread, which keeps its context across calls, so send follow-ups with the same label. Only one writing task runs at a time. Set readOnly for independent investigations; those run in parallel in fresh scout threads that cannot edit files. A router picks the sidekick's model tier per task, may advise you to keep the task, and escalates once to a stronger tier when the sidekick struggles. Returns the sidekick's concise report with STATUS/ESCALATION, the router's decisions, thread ID, elapsed time, and token usage. Refuses when a model would fall back to paid inference.`,
		inputSchema: {
			type: 'object',
			properties: {
				task: { type: 'string', description: 'Objective, with enough context for an agent that has not seen this conversation.' },
				reason: { type: 'string', description: 'One line: why delegate this instead of doing it yourself.' },
				label: { type: 'string', description: 'Short task name. Reuse it for follow-ups and retries of the same task.' },
				files: { type: 'array', items: { type: 'string' }, description: 'Relevant files or directories.' },
				constraints: { type: 'string', description: 'What must not change, conventions, scope limits.' },
				acceptance: { type: 'array', items: { type: 'string' }, description: 'Concrete, checkable acceptance criteria.' },
				readOnly: { type: 'boolean', description: 'Investigation only, in a fresh parallel scout thread that cannot edit files.' },
				tier: { type: 'string', description: 'Override the router with a sidekick tier name (see fusion_status). Omit normally.' },
			},
			required: ['task', 'reason'],
		},
		async execute(input, ctx) {
			await loadConfig()
			const i = input as unknown as DelegateInput & { reason: string; tier?: string }
			const lead = ctx.thread.id
			const readOnly = i.readOnly === true
			const label = (i.label ?? i.task.split('\n')[0]!.slice(0, 60)).trim()
			const attemptKey = `${lead}:${label}`
			let attempt = (attempts.get(attemptKey) ?? 0) + 1
			const base = () => ({
				at: new Date().toISOString(),
				lead,
				kind: readOnly ? ('scout' as const) : ('delegate' as const),
				label,
				reason: i.reason,
				attempt,
			})
			const refuse = (error: string, model = '-', effort = '-'): never => {
				record({ ...base(), model, effort, thread: null, outcome: 'refused', escalation: null, durationMs: 0, usage: null, error })
				throw new Error(error)
			}
			if (attempt > config.maxRetries + 1) {
				refuse(`Fusion Lite: "${label}" already failed or stopped short ${attempt - 1} times (maxRetries ${config.maxRetries}). Do it yourself or ask the user.`)
			}
			if (i.tier !== undefined && tierIndex(config.tiers, i.tier) < 0) {
				refuse(`Fusion Lite: unknown tier "${i.tier}". Tiers: ${config.tiers.map((t) => t.name).join(', ')}.`)
			}
			try {
				await guard(ctx, [])
			} catch (err) {
				refuse((err as Error).message)
			}
			const { avail, blocked } = await availableTiers(lead)
			if (!avail.size) refuse(`Fusion Lite refused to delegate: no sidekick model is billed to a subscription right now.\n${blocked.join('\n')}`)
			if (i.tier && !avail.has(i.tier)) refuse(`Fusion Lite: tier "${i.tier}" is unavailable: ${blocked.find((b) => b.startsWith(i.tier + ':')) ?? 'not billed to a subscription'}`)
			if (!readOnly) {
				if (writerBusy.has(lead)) refuse('Fusion Lite: the sidekick is already running a writing task for this thread. Wait for it, or use readOnly for an investigation.')
				writerBusy.add(lead)
			}
			let release: () => void = () => {}
			const t0 = Date.now()
			const brief = buildBrief({ ...i, label })
			try {
				// 1. Route the brief.
				let tierName: string
				let route: string
				if (i.tier) {
					tierName = i.tier
					route = 'lead override'
				} else {
					await syncExamples(ctx.tools)
					const c = await classifyBrief(lead, brief, avail)
					if (c.keep >= 0.7) {
						record({ ...base(), model: config.leadModel, effort: config.leadEffort, thread: null, outcome: 'kept', escalation: null, durationMs: Date.now() - t0, usage: null, route: c.route })
						return `Router: keep this task yourself (${c.route}). It looks like it needs frontier judgment. Nothing was delegated. To delegate anyway, call again with tier set.`
					}
					tierName = c.tier
					route = c.route
				}
				const floor = minTier.get(attemptKey)
				if (floor && tierIndex(config.tiers, floor) > tierIndex(config.tiers, tierName)) {
					const raised = avail.has(floor) ? floor : nextAvailableAbove(config.tiers, avail, floor)?.name
					if (raised) {
						route += `; raised to ${raised} (escalated earlier)`
						tierName = raised
					}
				}
				if (blocked.length) route += ` · unavailable: ${blocked.map((b) => b.split(':')[0]).join(', ')}`
				try {
					release = takeSlot(lead)
				} catch (err) {
					refuse((err as Error).message)
				}
				attempts.set(attemptKey, attempt)

				// 2. Run, judge, and escalate at most once inside this call.
				const out: string[] = []
				let previous: { tier: string; text: string } | null = null
				for (let pass = 0; pass < 2; pass++) {
					const passStart = Date.now()
					let thread: PluginThread | undefined
					let switchNote: string
					let handoff: string | null = null
					if (readOnly) {
						switchNote = 'fresh scout'
					} else {
						// A thread whose model changed with the config, or is no longer billed to a subscription, is not reused.
						const rec = sidekicks.get(lead)
						const connected = connectedSidekicks.get(lead)
						const cur = rec && connected?.id === rec.thread && rec.model === tierOf(rec.tier).model && avail.has(rec.tier) ? rec : undefined
						const plan = planSwitch(cur, tierName, config.tiers, Date.now(), config)
						tierName = plan.tier
						switchNote = `${plan.action}: ${plan.reason}`
						if (plan.action === 'reuse') thread = connected
						else if (plan.action === 'handoff') {
							handoff = await handoffSummary(connected!, ctx.signal)
							if (!handoff) switchNote += ' (handoff summary failed; starting from the brief alone)'
						}
					}
					const tier = tierOf(tierName)
					try {
						await guard(ctx, [tier.model])
					} catch (err) {
						refuse((err as Error).message, tier.model, tier.effort ?? 'default')
					}
					thread ??= await sidekickAgent(tier, readOnly).createThread({ parentThreadID: lead })
					workerThreads.add(thread.id)
					await ctx.thread.addLabels(['fusion-lite']).catch(() => {})

					const mode = tier.pushback
						? ''
						: '## How to work\nFollow the brief as written. Do not redesign the plan. If something in it looks wrong, finish what you safely can and put the doubt in ESCALATION.'
					const message = [
						mode,
						handoff ? `## Handoff from the previous sidekick thread\n${handoff}` : '',
						previous ? `## Earlier attempt\nThe ${previous.tier} sidekick tried this and fell short. Its report:\n${clip(previous.text, 6_000)}\nCheck its work in the checkout, then finish the task properly.` : '',
						brief,
					]
						.filter(Boolean)
						.join('\n\n')
					const r = await runTurn(thread, message, ctx.signal)
					const durationMs = Date.now() - passStart
					const usage = r.usage ? formatUsage(r.usage) : null
					if (!readOnly && !r.error && !ctx.signal.aborted) {
						connectedSidekicks.set(lead, thread)
						sidekicks.set(lead, { thread: thread.id, tier: tier.name, model: tier.model, contextTokens: r.lastContext, lastActiveAt: Date.now() })
						saveSidekicks()
					}
					const entry = { ...base(), model: tier.model, effort: tier.effort ?? 'default', thread: thread.id, durationMs, usage, tier: tier.name, route, switch: switchNote }
					if (ctx.signal.aborted) {
						record({ ...entry, outcome: 'cancelled', escalation: null })
						throw new Error('Delegation cancelled.')
					}
					if (r.error) {
						// A worker error is often a subscription usage limit; re-check routing next time.
						routingCache.delete(tier.model)
						// Never reuse a thread that errored; the next task starts a fresh sidekick.
						if (!readOnly && sidekicks.get(lead)?.thread === thread.id) {
							connectedSidekicks.delete(lead)
							sidekicks.delete(lead)
							saveSidekicks()
						}
						record({ ...entry, outcome: r.timedOut ? 'timeout' : 'error', escalation: null, error: r.error })
						throw new Error(
							r.timedOut
								? `Sidekick timed out after ${config.timeoutMinutes} minutes and was cancelled (thread ${thread.id}). Its partial work may be in the checkout; inspect it before retrying.`
								: `Sidekick failed (thread ${thread.id}): ${r.error}. Often a subscription usage limit; open the thread to see the provider error. The next delegation re-checks routing.`,
						)
					}
					const report = parseReport(r.text)
					const judged = await judgeReport(lead, brief, r.text, report.status, tier.name, r.usage, attempt)
					record({ ...entry, outcome: report.status, escalation: report.escalation, verdict: judged.note })
					const queue = pending.get(lead) ?? []
					const willEscalate = judged.verdict === 'escalate' && !!nextAvailableAbove(config.tiers, avail, tier.name) && pass === 0 && attempt < config.maxRetries + 1
					queue.push({ key: r.key, tier: tier.name, brief, report: r.text, status: report.status, verdict: judged.note, escalated: willEscalate, thread: thread.id })
					pending.set(lead, queue)
					out.push(
						`Pass ${pass + 1}: ${tier.name} = ${tier.model} (${tier.effort ?? 'default effort'}) · thread ${thread.id} · ${formatDuration(durationMs)} · attempt ${attempt}`,
						`  route: ${route}`,
						`  thread: ${switchNote}`,
						`  usage: ${usage ?? 'unavailable'}`,
						`  status: ${report.status}${report.escalation ? ` · ESCALATION: ${report.escalation}` : ''} · verdict: ${judged.note}`,
					)

					const next = nextAvailableAbove(config.tiers, avail, tier.name)
					if (judged.verdict === 'escalate' && next && pass === 0 && attempt < config.maxRetries + 1) {
						minTier.set(attemptKey, next.name)
						previous = { tier: tier.name, text: r.text }
						tierName = next.name
						route = `escalated from ${tier.name} by router`
						attempt++
						attempts.set(attemptKey, attempt)
						continue
					}
					if (judged.verdict === 'accept' && report.status === 'done') attempts.delete(attemptKey)
					const advice =
						judged.verdict === 'accept'
							? 'Verify the acceptance criteria that matter yourself before accepting this work.'
							: judged.verdict === 'reclaim'
								? 'Router: reclaim. This task needs your judgment: take it back, resolve the escalation, or ask the user. Do not resend it unchanged.'
								: 'Router: escalate, but no stronger attempt is left. Do it yourself or rebrief it with what went wrong.'
					return [...out, '', r.text.trim(), '', advice].join('\n')
				}
				throw new Error('unreachable')
			} finally {
				release()
				if (!readOnly) writerBusy.delete(lead)
			}
		},
	})

	amp.registerTool({
		name: 'fusion_review',
		title: 'Cross-provider review',
		transcriptGroup: { active: 'Reviewer checking changes', complete: 'Reviewer finished' },
		description:
			'Ask an independent reviewer from a different model provider to review the current uncommitted changes (or a named commit range). Use only for high-risk work such as security, concurrency, migrations, data loss, or public APIs, and at most once per change. The reviewer cannot edit files.',
		inputSchema: {
			type: 'object',
			properties: {
				intent: { type: 'string', description: 'What the change is meant to do and its acceptance criteria.' },
				reason: { type: 'string', description: 'Why this change is high-risk enough to need a review.' },
				scope: { type: 'string', description: 'What to review, such as "uncommitted changes" (default), "HEAD~2..HEAD", or specific paths.' },
			},
			required: ['intent', 'reason'],
		},
		async execute(input, ctx) {
			await loadConfig()
			const { intent, reason, scope } = input as { intent: string; reason: string; scope?: string }
			const lead = ctx.thread.id
			await guard(ctx, [config.reviewerModel])
			const release = takeSlot(lead)
			const t0 = Date.now()
			const base = { at: new Date().toISOString(), lead, kind: 'review' as const, label: 'review', reason, model: config.reviewerModel, effort: config.reviewerEffort, attempt: 1 }
			try {
				const reviewer = amp.createAgent({
					name: 'Fusion Lite reviewer',
					model: config.reviewerModel as `${string}/${string}`,
					reasoningEffort: config.reviewerEffort,
					instructions: REVIEWER_INSTRUCTIONS,
					tools: { exclude: [...SIDEKICK_TOOL_EXCLUDES, ...READ_ONLY_EXCLUDES] },
					display: { label: 'Fusion reviewer', color: '#9333ea' },
				})
				const thread = await reviewer.createThread({ parentThreadID: lead })
				workerThreads.add(thread.id)
				const r = await runTurn(thread, `Review ${scope?.trim() || 'the uncommitted changes in this checkout (git status, git diff)'}.\n\nIntent and acceptance criteria:\n${intent}`, ctx.signal)
				const durationMs = Date.now() - t0
				const usage = r.usage ? formatUsage(r.usage) : null
				if (r.error) {
					record({ ...base, thread: thread.id, outcome: r.timedOut ? 'timeout' : 'error', escalation: null, durationMs, usage, error: r.error })
					throw new Error(`Reviewer ${r.timedOut ? 'timed out' : 'failed'} (thread ${thread.id}): ${r.error}`)
				}
				const verdict = /VERDICT:\s*(approve|changes_requested)/i.exec(r.text)?.[1]?.toLowerCase() as 'approve' | 'changes_requested' | undefined
				record({ ...base, thread: thread.id, outcome: verdict ?? 'unknown', escalation: null, durationMs, usage })
				return `Reviewer ${config.reviewerModel} (${config.reviewerEffort}) · thread ${thread.id} · ${formatDuration(durationMs)}\nUsage: ${usage ?? 'unavailable'}\nVerdict: ${verdict ?? 'unknown'}\n\n${r.text.trim()}\n\nWeigh each finding yourself; do not start another review round for the same change.`
			} finally {
				release()
			}
		},
	})

	amp.registerTool({
		name: 'fusion_status',
		title: 'Fusion Lite status',
		description:
			'Show Fusion Lite model assignments, billing routing checks, the persistent sidekick thread, and every delegation and review in this thread with reason, outcome, escalations, retries, time and tokens. Set cost true to also fetch Amp-billed cost per worker thread.',
		inputSchema: { type: 'object', properties: { cost: { type: 'boolean' } } },
		async execute(input, ctx) {
			await loadConfig()
			const lead = ctx.thread.id
			// The ledger file is the record of truth: it survives plugin reloads.
			const own: LedgerEntry[] = []
			try {
				for (const line of readFileSync(ledgerFile, 'utf8').split('\n')) {
					if (!line) continue
					const e = JSON.parse(line) as LedgerEntry
					if (e.lead === lead) own.push(e)
				}
			} catch {}
			const lines = [
				`Lead: ${config.leadModel} (${config.leadEffort})`,
				`Sidekick tiers (default ${config.defaultTier}): ${config.tiers.map((t) => `${t.name}=${t.model}${t.effort ? ` (${t.effort})` : ''}`).join(', ')}`,
				`Router: ${config.decisionModel === 'none' ? 'rules only' : config.decisionModel} · compact at ${Math.round(config.switchContextTokens / 1000)}k tokens · cache cold after ${config.cacheColdMinutes}m`,
				`Reviewer: ${config.reviewerModel} (${config.reviewerEffort})`,
				`Paid fallback: ${config.allowPaidFallback ? 'allowed' : 'blocked'} · timeout ${config.timeoutMinutes}m · maxParallel ${config.maxParallel} · maxRetries ${config.maxRetries}`,
				...configWarnings.map((w) => `Config warning: ${w}`),
				'',
				'Routing:',
				...(routingCache.size
					? [...routingCache.values()].map(({ r }) => `- ${r.model}: ${r.ok ? r.billing : 'FAILED'} via ${r.connection ?? '?'}${r.error ? ` (${r.error})` : ''}`)
					: ['- not checked yet (checked on first delegation)']),
				'',
				(() => {
					const sk = sidekicks.get(lead)
					return sk ? `${connectedSidekicks.has(lead) ? 'Persistent' : 'Previous'} sidekick: ${sk.thread} · ${sk.tier} · context ${Math.round(sk.contextTokens / 1000)}k · idle ${formatDuration(Date.now() - sk.lastActiveAt)}` : 'Persistent sidekick: none yet'
				})(),
				'',
				`Learned outcomes (${examples.size} delegations, all threads):`,
				...Object.entries(tierStats([...examples.values()])).map(([t, c]) => `- ${t}: ${c.n} · success ${c.success}, partial ${c.partial}, failed ${c.failed} · too weak ${c.too_weak}, right ${c.right}, overkill ${c.overkill} · steered ${c.steered}`),
				'',
				`Ledger (${own.length}):`,
				...own.map(
					(e) =>
						`- ${e.at.slice(11, 19)} ${e.kind} "${e.label}" #${e.attempt} → ${e.outcome}${e.escalation ? ` [ESCALATION: ${e.escalation}]` : ''} · ${e.model} · ${formatDuration(e.durationMs)} · ${e.usage ?? '-'} · ${e.thread ?? '-'}\n  reason: ${e.reason}${e.route ? `\n  route: ${e.route}` : ''}${e.switch ? `\n  thread: ${e.switch}` : ''}${e.verdict ? `\n  verdict: ${e.verdict}` : ''}${e.error ? `\n  error: ${e.error.slice(0, 200)}` : ''}`,
				),
			]
			if ((input as { cost?: boolean }).cost) {
				lines.push('', 'Amp-billed cost (subscription usage is not priced):')
				for (const id of [...new Set(own.map((e) => e.thread).filter(Boolean))] as ThreadID[]) {
					try {
						const usage = String(await ctx.tools.call('amp.get_usage', { thread: id }))
						lines.push(`- ${id}: ${/Cost:[^\n]*|[^\n]*unavailable[^\n]*/i.exec(usage)?.[0] ?? usage.split('\n').slice(0, 2).join(' ')}`)
					} catch (err) {
						lines.push(`- ${id}: unavailable (${String(err).slice(0, 120)})`)
					}
				}
			}
			return lines.join('\n')
		},
	})
}
