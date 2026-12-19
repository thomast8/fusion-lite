// @amp-agent-mode {"key":"fusion-lite-gpt","label":"Fusion Lite, GPT"}
// @amp-agent-mode {"key":"fusion-lite-claude","label":"Fusion Lite, Claude"}

import type { DecisionModel, PluginAPI, PluginThread, PluginToolContext, PluginToolDefinition, QuickAction, Subscription, ThreadID, ThreadMessage } from '@ampcode/plugin'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { precedentStore } from './learning'
import {
	buildBrief,
	exhaustedProviders,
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
	workerProgress,
} from './lib'

export const description =
	'Fusion Lite: an Astra or Opus lead plans and reviews. Jev routes implementation and tests to subscription-backed sidekicks, skipping exhausted providers.'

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
- Whenever a Fusion tool returns a worker link and runId, immediately include the Markdown link in a short progress message so the user can follow the work in Amp. Then call fusion_wait with that runId. Collect every report before ending your turn, including after a worker switch.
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

const modelNames: Record<string, string> = {
	'openai/gpt-6-luna': 'GPT-6 Luna',
	'openai/gpt-6.1-terra': 'GPT-6.1 Terra',
	'openai/gpt-6.2-sol': 'GPT-6.2 Sol',
	'openai/gpt-6.3-astra': 'GPT-6.3 Astra',
	'anthropic/claude-haiku-5-5': 'Claude Haiku 5.5',
	'anthropic/claude-sonnet-5-5': 'Claude Sonnet 5.5',
	'anthropic/claude-opus-5-5': 'Claude Opus 5.5',
}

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
	// Each writing pass gets its own record, so a late collection cannot mark a later pass complete.
	interface ConnectedWriter { thread: PluginThread; completed: boolean }
	const connectedSidekicks = new Map<ThreadID, ConnectedWriter>()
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

	const modes: Subscription[] = []
	const addMode = (key: string, label: string, model: string) => {
		const leadAgent = amp.createAgent({
			name: `${label} lead`,
			model: model as `${string}/${string}`,
			reasoningEffort: config.leadEffort,
			instructions: LEAD_INSTRUCTIONS,
			// Bulk work goes through fusion_delegate; Task and create_thread would spawn more lead-priced agents.
			tools: { exclude: ['Task', 'create_thread'] },
			display: { label, color: '#0e7490' },
		})
		modes.push(amp.registerAgentMode({
			key,
			description: `Lead ${model} (${config.leadEffort}) plans and reviews. Jev routes implementation to eligible sidekicks.`,
			agent: leadAgent.definition,
		}))
	}
	const registerMode = () => {
		for (const mode of modes.splice(0)) mode.unsubscribe()
		addMode('fusion-lite-gpt', 'Fusion Lite, GPT', config.leadModel)
		addMode('fusion-lite-claude', 'Fusion Lite, Claude', 'anthropic/claude-opus-5-5')
	}
	const activeLead = async (thread: PluginThread) => {
		const { definition } = await thread.agent()
		return definition.kind === 'agent-definition' ? definition.model : definition.mode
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

	const quota = async () => {
		if (config.allowPaidFallback) return new Set<string>()
		const usage = await amp.$`amp usage`.catch(() => null)
		const out = exhaustedProviders(usage?.stdout ?? '')
		for (const model of routingCache.keys()) if (out.has(model.split('/')[0]!)) routingCache.delete(model)
		return out
	}

	const checkRouting = async (model: string, thread: ThreadID, since = 0): Promise<Routing> => {
		const cached = routingCache.get(model)
		if (cached && cached.at >= since && Date.now() - cached.at < ROUTING_TTL_MS) return cached.r
		const res = await amp.$`amp config model-providers check-access --provider-model ${model} --thread ${thread}`
		const routing = parseRouting(model, res.stdout || res.stderr)
		routingCache.set(model, { r: routing, at: Date.now() })
		return routing
	}

	/** Tiers whose model is billed to a subscription right now (or allowed by allowPaidFallback). */
	const availableTiers = async (thread: ThreadID, leadModel: string) => {
		const out = await quota()
		const checks = await Promise.all(config.tiers.map(async (t) => {
			if (t.model === leadModel) return [t, 'already the lead'] as const
			if (out.has(t.model.split('/')[0]!)) return [t, 'subscription exhausted'] as const
			return [t, routingBlocker(await checkRouting(t.model, thread), config.allowPaidFallback)] as const
		}))
		return {
			avail: new Set(checks.filter(([, b]) => !b).map(([t]) => t.name)),
			blocked: checks.filter(([, b]) => b).map(([t, b]) => `${t.name}: ${b}`),
		}
	}

	const guard = (ctx: { thread: PluginThread }) => {
		if (workerThreads.has(ctx.thread.id)) {
			throw new Error('Fusion Lite workers cannot delegate further (recursion guard). Do the work yourself.')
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

	const runTurn = async (thread: PluginThread, brief: string, signal: AbortSignal, onSubmitted?: () => void) => {
		const marker = `[fusion:${crypto.randomUUID().slice(0, 8)}]`
		if (signal.aborted) return { key: marker.slice(8, 16), text: '', usage: null, lastContext: 0, timedOut: false, error: 'cancelled' }
		const onAbort = () => void thread.cancel().catch(() => {})
		signal.addEventListener('abort', onAbort, { once: true })
		try {
			try {
				const [reply] = await Promise.all([
					thread.waitForResponse({ timeoutMs: config.timeoutMinutes * 60_000 }),
					thread.appendUserMessage({ type: 'user-message', content: `${marker}\n${brief}` }).then(() => {
						if (signal.aborted) onAbort()
						else onSubmitted?.()
					}),
				])
				const u = await turnUsage(thread, marker).catch(() => null)
				return { key: marker.slice(8, 16), text: textOf(reply), usage: u?.usage ?? null, lastContext: u?.lastContext ?? 0, timedOut: false, error: null }
			} catch (err) {
				onSubmitted = undefined // A late append must not announce a failed pass.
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

	// Command IDs appear in Amp's tooltip. Only concurrent workers need a numbered suffix.
	const progressCommands = new Set<string>()
	const expanded = new Map<ThreadID, () => void>()

	// Transcript titles are static. Show the actual assignment only after routing and reuse resolve.
	const runAssigned = async (lead: PluginThread, worker: PluginThread, assignment: string, task: string, brief: string, run: WorkerRun) => {
		const started = Date.now()
		const [role, model] = assignment.split(' · ')
		const base = `toggle-${role!.toLowerCase()}-progress`
		let id = base
		for (let n = 2; progressCommands.has(id); n++) id = `${base}-${n}`
		progressCommands.add(id)
		const shortModel = model!.replace(/^(GPT-[\d.]+ |Claude )/, '').replace(/ [\d.]+$/, '')
		const toggle = { action: 'run-command', args: { command: id }, icon: 'activity' } as const
		const label = () => {
			const elapsed = formatDuration(Date.now() - started)
			const text = `${role} · ${shortModel} · ${elapsed}`
			return { ...toggle, text: text.length <= 40 ? text : `${role} · ${elapsed}` }
		}
		let submitted = false
		let active = true
		let command: Subscription | undefined
		let button: QuickAction | undefined
		let collapse: (() => void) | undefined
		let clock: ReturnType<typeof setInterval> | undefined
		try {
			command = amp.registerCommand(id, { title: `Toggle progress: ${assignment}` }, ctx => {
				if (!active || ctx.thread?.id !== lead.id) return
				if (collapse) return collapse()
				expanded.get(lead.id)?.()

				let timer: ReturnType<typeof setTimeout> | undefined
				const hide = () => {
					clearTimeout(timer)
					expanded.delete(lead.id)
					collapse = undefined
					if (active) button?.update(label())
				}
				collapse = hide
				expanded.set(lead.id, hide)
				const refresh = async () => {
					const messages = submitted ? await worker.messages({ full: true, from: 'end', limit: 12 }).catch(() => []) : []
					// The user may have switched workers or reopened this one during the read.
					if (collapse !== hide) return
					button?.update({ ...toggle, text: workerProgress(role!, task, messages) })
					timer = setTimeout(() => void refresh().catch(hide), 5000)
				}
				void refresh().catch(hide)
			})
			button = lead.createQuickAction(label())
			clock = setInterval(() => {
				if (!collapse) button?.update(label())
			}, 5000)
		} catch (err) {
			amp.logger.log('Could not display worker progress', err)
		}
		try {
			return await runTurn(worker, brief, run.signal, () => {
				submitted = true
				run.announce(assignment, worker.id)
			})
		} finally {
			active = false
			clearInterval(clock)
			progressCommands.delete(id)
			collapse?.()
			button?.unsubscribe()
			command?.unsubscribe()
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

	// ---- Learning: a per-lead local cache and private routing histories --------------------------
	const store = precedentStore(amp)
	const localExamples = (lead: ThreadID): Example[] => {
		try { return JSON.parse(readFileSync(join(cacheDir, `examples-${lead}.json`), 'utf8')) as Example[] }
		catch { return [] }
	}
	const saveExamples = async (tools: Parameters<typeof store.save>[0], lead: PluginThread, changes: Example[]) => {
		const next = new Map([...localExamples(lead.id), ...changes].map(e => [e.key, e]))
		try { writeFileSync(join(cacheDir, `examples-${lead.id}.json`), JSON.stringify([...next.values()].slice(-40)), { mode: 0o600 }) }
		catch { amp.logger.log('Fusion Lite could not update the local precedent cache') }
		try { await store.save(tools, lead, changes) }
		catch (err) { amp.logger.log('Fusion Lite could not save private precedent history:', String(err).slice(0, 160)) }
	}
	const examplesFor = async (tools: Parameters<typeof store.read>[0], lead: ThreadID) => {
		const remote = await store.read(tools, lead).catch(() => {
			amp.logger.log('Fusion Lite could not discover private precedent histories')
			return []
		})
		return [...new Map([...localExamples(lead), ...remote].map(e => [e.key, e])).values()]
	}

	/** Delegations awaiting credit assignment when the lead's turn ends. */
	interface Pending { key: string; tier: string; model: string; task: string; brief: string; report: string; status: ReportStatus; verdict: string; escalated: boolean }
	const pending = new Map<ThreadID, Pending[]>()
	/** Examples labeled at the end of the lead's last turn, checked for steering on the next user message. */
	const lastTurn = new Map<ThreadID, { examples: Example[]; answer: string }>()

	/** Credit assignment at the end of the lead's turn: did the routed model get it right? */
	amp.on('agent.end', async (event, ctx) => {
		// A progress message can end a turn before the lead collects its workers.
		if (event.status === 'done') {
			const ids = [...runs].filter(([, run]) => run.lead === event.thread.id).map(([id]) => id)
			if (ids.length) return { action: 'continue' as const, userMessage: `Collect the remaining Fusion reports with fusion_wait before finishing. Pending runIds: ${ids.join(', ')}.` }
		} else {
			stopRuns(event.thread.id)
		}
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
			const e: Example = { key: it.key, tier: it.tier, model: it.model, ...credit, steered: false, brief: it.task.trim().slice(0, 600), at: new Date().toISOString() }
			done.push(e)
			amp.logger.log(`credit ${e.key} ${e.tier}: ${e.outcome}/${e.fit} (${how})`)
		}
		await saveExamples(ctx.tools, ctx.thread, done)
		lastTurn.set(event.thread.id, { examples: done, answer: answerText })
	})

	/** Steering: if the user's next message corrects the result, the delegations behind it get the blame. */
	amp.on('agent.start', async (event, ctx) => {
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
				await saveExamples(ctx.tools, ctx.thread, last.examples.map(e => ({ ...e, steered: true, outcome: e.outcome === 'success' ? 'partial' : e.outcome })))
				amp.logger.log(`steering detected (${pct(r.noul)}); ${last.examples.length} examples marked`)
			}
		} catch (err) {
			amp.logger.log('steering check failed', err)
		}
		return {}
	})

	/** On each brief: the cheapest tier likely to succeed, and whether the lead should keep the task. */
	const classifyBrief = async (lead: ThreadID, brief: string, reason: string, avail: Set<string>, tools: Parameters<typeof examplesFor>[0]) => {
		const fallback = nearestAvailable(config.tiers, avail, config.defaultTier)!
		const choices = config.tiers.filter((t) => avail.has(t.name))
		if (config.decisionModel === 'none') return { tier: fallback, keep: 0, route: 'default tier (decision model off)' }
		if (choices.length === 1) return { tier: fallback, keep: 0, route: 'only available model' }
		const precs = precedents(brief, (await examplesFor(tools, lead)).filter(e => choices.some(t => t.name === e.tier && t.model === e.model)))
		try {
			const r = await amp.ai.decide({
				threadID: lead,
				model: config.decisionModel as DecisionModel,
				state: {
					delegationReason: clip(reason, 500),
					brief: clip(brief, precs.length ? 15_000 : 20_000),
					...(precs.length ? { pastSimilarTasks: precs.map(e => ({ id: e.key, brief: e.brief, tier: e.tier, model: e.model, outcome: e.outcome, modelFit: e.fit, userHadToSteer: e.steered })) } : {}),
				},
				questions: {
					tier: {
						type: 'choice',
						instructions: 'Choose the least costly tier likely to finish correctly on the first try. Judge what the worker must still figure out separately from how much it must implement. A fixed spec, working reference and parity tests reduce uncertainty even across many files. Match execution volume to a capable implementer. Reserve deep reasoning for unresolved technical problems, even in one file. Use similar outcomes to avoid underpowered or excessive choices. Break equal-fit ties by higher speed (10 fastest), then earlier tier.',
						criteria: Object.fromEntries(choices.map((t) => [t.name, `${t.use || t.model}${t.speed === undefined ? '' : ` Indicative speed: ${t.speed}/10.`}`])),
					},
					keep: {
						type: 'noul',
						instructions: 'The lead must resolve an open product or architecture decision, conflicting requirements, or a correctness judgment the worker cannot verify. A long implementation or a difficult diagnosis with a testable outcome can be delegated.',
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

	// The lead can post a native transcript link only between tool calls. Each accepted
	// brief resolves one call and reserves the next for a report or a replacement worker.
	interface WorkerRun {
		signal: AbortSignal
		announce(assignment: string, thread: ThreadID): void
		archive?: PluginThread
		completedWriter?: ConnectedWriter
	}
	type Update = { text: string; result: WorkerRun } | { error: unknown } | { link: string; next: Promise<Update> }
	const runs = new Map<string, { lead: ThreadID; next: Promise<Update>; cancel: () => void; waiting: boolean }>()
	const archiveWorker = async (worker: PluginThread, signal: AbortSignal) => {
		try {
			if (await worker.state.get() !== 'idle' || signal.aborted) return
			const { exitCode } = await amp.$`amp threads archive ${worker.id}`
			if (exitCode !== 0) amp.logger.log(`Could not archive Fusion worker ${worker.id}: exit ${exitCode}`)
		} catch (err) {
			amp.logger.log(`Could not archive Fusion worker ${worker.id}`, err)
		}
	}
	const collect = async (runId: string, ctx: PluginToolContext) => {
		const run = runs.get(runId)
		if (!run || run.lead !== ctx.thread.id) throw new Error('No pending Fusion run with this ID in this thread.')
		if (run.waiting) throw new Error('Already waiting for this Fusion run.')
		run.waiting = true
		ctx.signal.addEventListener('abort', run.cancel, { once: true })
		try {
			if (ctx.signal.aborted) run.cancel()
			const update = await run.next
			ctx.signal.throwIfAborted()
			if (!runs.has(runId)) throw new Error('Fusion run cancelled.')
			if ('error' in update) throw update.error
			if ('text' in update) {
				const { completedWriter, archive } = update.result
				if (completedWriter) completedWriter.completed = true
				// Sidebar cleanup must not delay a completed report.
				if (archive) void archiveWorker(archive, ctx.signal)
				return update.text
			}
			const nextId = crypto.randomUUID()
			runs.set(nextId, { ...run, next: update.next, waiting: false })
			return `Worker started. Share ${update.link} in a progress message now, then call fusion_wait with runId: ${nextId}.`
		} finally {
			ctx.signal.removeEventListener('abort', run.cancel)
			runs.delete(runId)
		}
	}
	const registerWorker = ({ execute, ...definition }: Omit<PluginToolDefinition, 'execute'> & {
		execute(input: Record<string, unknown>, ctx: PluginToolContext, run: WorkerRun): Promise<string>
	}) => amp.registerTool({
		...definition,
		async execute(input, ctx) {
			ctx.signal.throwIfAborted()
			const controller = new AbortController()
			let update = Promise.withResolvers<Update>()
			const cancel = () => {
				controller.abort()
				update.resolve({ error: new Error('Fusion run cancelled.') })
			}
			const id = crypto.randomUUID()
			runs.set(id, { lead: ctx.thread.id, next: update.promise, cancel, waiting: false })
			const announce = (assignment: string, thread: ThreadID) => {
				if (controller.signal.aborted) return
				const url = new URL(`/threads/${thread}`, amp.system.ampURL).href
				const previous = update
				update = Promise.withResolvers<Update>()
				previous.resolve({ link: `[${assignment}](${url})`, next: update.promise })
			}
			// Keep early completions and errors until the lead collects them. Never reject an unattended promise.
			const workerRun: WorkerRun = { signal: controller.signal, announce }
			void execute(input, ctx, workerRun).then(
				text => update.resolve({ text, result: workerRun }), error => update.resolve({ error }),
			)
			return collect(id, ctx)
		},
	})

	// Stop also works between the launch and wait calls, when neither tool owns a signal.
	const stopRuns = (lead?: ThreadID) => {
		for (const [id, run] of runs) {
			if (lead && run.lead !== lead) continue
			run.cancel()
			runs.delete(id)
		}
	}
	amp.onDispose(() => stopRuns())

	amp.registerTool({
		name: 'fusion_wait',
		title: 'Wait for Fusion worker',
		defer: false,
		description: 'After sharing the worker link, wait for the report. If a new worker starts, share its link and wait with the new runId. Each runId is valid once in this lead thread.',
		inputSchema: { type: 'object', properties: { runId: { type: 'string', description: 'Run ID from the worker start notice, not the thread ID.' } }, required: ['runId'] },
		execute: (input, ctx) => collect(String(input.runId), ctx),
	})

	registerWorker({
		name: 'fusion_delegate',
		title: 'Delegate to sidekick',
		defer: false,
		transcriptGroup: { active: 'Routing work', complete: 'Routed work' },
		description: `Hand a bounded task to the Fusion Lite sidekick. Share the returned Markdown link immediately in a progress message, then call fusion_wait with the runId for the report. Writing tasks reuse one sidekick per lead thread; send follow-ups with the same label. Only one writing task runs at a time. Set readOnly for parallel investigations in fresh scouts. The router picks a model, may advise keeping the task, and can escalate once. Refuses paid fallback by default.`,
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
		async execute(input, ctx, run) {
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
				guard(ctx)
			} catch (err) {
				refuse((err as Error).message)
			}
			const started = Date.now()
			const leadModel = await activeLead(ctx.thread)
			const { avail, blocked } = await availableTiers(lead, leadModel)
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
					const c = await classifyBrief(lead, brief, i.reason, avail, ctx.tools)
					if (c.keep >= 0.7) {
						record({ ...base(), model: leadModel, effort: config.leadEffort, thread: null, outcome: 'kept', escalation: null, durationMs: Date.now() - t0, usage: null, route: c.route })
						return `Router: keep this task yourself (${c.route}). It looks like it needs frontier judgment. Nothing was delegated. To delegate anyway, call again with tier set.`
					}
					tierName = c.tier
					route = c.route
				}
				const floor = minTier.get(attemptKey)
				if (!i.tier && floor && tierIndex(config.tiers, floor) > tierIndex(config.tiers, tierName)) {
					const raised = avail.has(floor) ? floor : nextAvailableAbove(config.tiers, avail, floor)?.name
					if (raised) {
						route += `; raised to ${raised} (escalated earlier)`
						tierName = raised
					}
				}
				if (blocked.length) route += ` · excluded: ${blocked.map(b => b.endsWith('subscription exhausted') || b.endsWith('already the lead') ? b : b.split(':')[0]).join(', ')}`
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
					const since = pass ? passStart : started
					// A cached route can shortlist a model but cannot authorize a new worker turn.
					const eligible = async (model: string) => !routingBlocker(await checkRouting(model, lead, since), config.allowPaidFallback)
					while (!await eligible(tierOf(tierName).model)) {
						avail.delete(tierName)
						const alternate = nearestAvailable(config.tiers, avail, tierName)
						if (i.tier || !alternate) return refuse(`Fusion Lite: ${tierName} lost its eligible route. No worker started for this pass.`)
						route += `; ${tierName} unavailable, switching to ${alternate}`
						tierName = alternate
					}
					let thread: PluginThread | undefined
					let switchNote: string
					let handoff: string | null = null
					let previousWriter = readOnly ? undefined : connectedSidekicks.get(lead)
					if (readOnly) {
						switchNote = 'fresh scout'
					} else {
						// A thread whose model changed with the config, or is no longer billed to a subscription, is not reused.
						const rec = sidekicks.get(lead)
						const connected = previousWriter?.thread
						const cur = rec && connected?.id === rec.thread && rec.model === tierOf(rec.tier).model && avail.has(rec.tier) && await eligible(rec.model) ? rec : undefined
						const plan = cur && i.tier && cur.tier !== tierName
							? { action: 'handoff', tier: tierName, reason: 'explicit tier override' }
							: planSwitch(cur, tierName, config.tiers, Date.now(), config)
						tierName = plan.tier
						switchNote = `${plan.action}: ${plan.reason}`
						if (plan.action === 'reuse') thread = connected
						else if (plan.action === 'handoff') {
							handoff = await handoffSummary(connected!, run.signal)
							if (!handoff) {
								previousWriter = undefined
								connectedSidekicks.set(lead, { thread: connected!, completed: false })
								switchNote += ' (handoff summary failed; starting from the brief alone)'
							}
						}
					}
					const tier = tierOf(tierName)
					run.signal.throwIfAborted()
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
					const assignment = `${readOnly ? 'Scout' : 'Sidekick'} · ${modelNames[tier.model] ?? tier.model}`
					const writer = readOnly ? undefined : { thread, completed: false }
					if (writer && previousWriter?.thread === thread) connectedSidekicks.set(lead, writer)
					const r = await runAssigned(ctx.thread, thread, assignment, i.task, message, run)
					const durationMs = Date.now() - passStart
					const usage = r.usage ? formatUsage(r.usage) : null
					if (writer && !r.error && !run.signal.aborted) {
						if (previousWriter?.completed && previousWriter.thread.id !== thread.id) run.archive = previousWriter.thread
						connectedSidekicks.set(lead, writer)
						sidekicks.set(lead, { thread: thread.id, tier: tier.name, model: tier.model, contextTokens: r.lastContext, lastActiveAt: Date.now() })
						saveSidekicks()
					}
					const entry = { ...base(), model: tier.model, effort: tier.effort ?? 'default', thread: thread.id, durationMs, usage, tier: tier.name, route, switch: switchNote }
					if (run.signal.aborted) {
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
						if (!r.timedOut && !i.tier && pass === 0 && attempt < config.maxRetries + 1) {
							const provider = tier.model.split('/')[0]!
							const exhausted = await quota()
							if (/usage limit reached|subscription (?:usage )?limit|quota exceeded|insufficient_quota/i.test(r.error)) exhausted.add(provider)
							if (exhausted.has(provider)) {
								for (const t of config.tiers) if (exhausted.has(t.model.split('/')[0]!)) avail.delete(t.name)
								const alternate = nearestAvailable(config.tiers, avail, tier.name)
								if (alternate) {
									route = `${tier.name} quota exhausted; retrying on ${alternate}`
									out.push(`${assignment} · Pass 1: ${route} (thread ${thread.id})`)
									previous = { tier: tier.name, text: 'Subscription exhausted. Check the working tree for partial work before continuing. Do not repeat completed actions.' }
									tierName = alternate
									attempts.set(attemptKey, ++attempt)
									continue
								}
							}
						}
						throw new Error(
							r.timedOut
								? `${assignment} timed out after ${config.timeoutMinutes} minutes and was cancelled (thread ${thread.id}). Its partial work may be in the checkout; inspect it before retrying.`
								: `${assignment} failed (thread ${thread.id}): ${r.error}. Often a subscription usage limit; open the thread to see the provider error. The next delegation re-checks routing.`,
						)
					}
					const report = parseReport(r.text)
					const judged = await judgeReport(lead, brief, r.text, report.status, tier.name, r.usage, attempt)
					run.signal.throwIfAborted()
					record({ ...entry, outcome: report.status, escalation: report.escalation, verdict: judged.note })
					const queue = pending.get(lead) ?? []
					const willEscalate = judged.verdict === 'escalate' && !!nextAvailableAbove(config.tiers, avail, tier.name) && pass === 0 && attempt < config.maxRetries + 1
					queue.push({ key: r.key, tier: tier.name, model: tier.model, task: i.task, brief, report: r.text, status: report.status, verdict: judged.note, escalated: willEscalate })
					pending.set(lead, queue)
					out.push(
						`${assignment} · Pass ${pass + 1}: ${tier.name} = ${tier.model} (${tier.effort ?? 'default effort'}) · thread ${thread.id} · ${formatDuration(durationMs)} · attempt ${attempt}`,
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
					if (judged.verdict === 'accept' && report.status === 'done') {
						attempts.delete(attemptKey)
						if (!report.escalation) {
							if (writer) run.completedWriter = writer
							else run.archive = thread
						}
					}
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

	registerWorker({
		name: 'fusion_review',
		title: 'Independent review',
		transcriptGroup: { active: 'Starting reviewer', complete: 'Started reviewer' },
		description:
			'Ask an independent reviewer to review the current changes or commit range. Share the returned Markdown link immediately in a progress message, then call fusion_wait with the runId for the verdict. Prefers another provider, with a different model on the same subscription as backup. Use once for high-risk work only. Set tier only when the user requests a specific reviewer.',
		inputSchema: {
			type: 'object',
			properties: {
				intent: { type: 'string', description: 'What the change is meant to do and its acceptance criteria.' },
				reason: { type: 'string', description: 'Why this change is high-risk enough to need a review.' },
				scope: { type: 'string', description: 'What to review, such as "uncommitted changes" (default), "HEAD~2..HEAD", or specific paths.' },
				tier: { type: 'string', description: 'Optional reviewer override by sidekick tier name.' },
			},
			required: ['intent', 'reason'],
		},
		async execute(input, ctx, run) {
			await loadConfig()
			const { intent, reason, scope, tier } = input as { intent: string; reason: string; scope?: string; tier?: string }
			const lead = ctx.thread.id
			guard(ctx)
			const leadModel = await activeLead(ctx.thread)
			const out = await quota()
			const candidates = tier ? config.tiers.filter(t => t.name === tier).map(t => t.model)
				: [config.reviewerModel, ...config.tiers.filter(t => ['astra', 'sol', 'sonnet'].includes(t.name)).reverse().map(t => t.model)]
			let model: string | undefined
			for (const candidate of new Set(candidates)) {
				if (candidate === leadModel || out.has(candidate.split('/')[0]!)) continue
				routingCache.delete(candidate)
				if (!routingBlocker(await checkRouting(candidate, lead), config.allowPaidFallback)) {
					model = candidate
					break
				}
			}
			if (!model) throw new Error(`No eligible independent reviewer for ${tier ?? 'the configured roster'}. Check fusion_status.`)
			const release = takeSlot(lead)
			const t0 = Date.now()
			const base = { at: new Date().toISOString(), lead, kind: 'review' as const, label: 'review', reason, model, effort: config.reviewerEffort, attempt: 1 }
			try {
				const reviewer = amp.createAgent({
					name: 'Fusion Lite reviewer',
					model: model as `${string}/${string}`,
					reasoningEffort: config.reviewerEffort,
					instructions: REVIEWER_INSTRUCTIONS,
					tools: { exclude: [...SIDEKICK_TOOL_EXCLUDES, ...READ_ONLY_EXCLUDES] },
					display: { label: 'Fusion reviewer', color: '#9333ea' },
				})
				run.signal.throwIfAborted()
				const thread = await reviewer.createThread({ parentThreadID: lead })
				workerThreads.add(thread.id)
				const assignment = `Reviewer · ${modelNames[model] ?? model}`
				const r = await runAssigned(ctx.thread, thread, assignment, intent, `Review ${scope?.trim() || 'the uncommitted changes in this checkout (git status, git diff)'}.\n\nIntent and acceptance criteria:\n${intent}`, run)
				const durationMs = Date.now() - t0
				const usage = r.usage ? formatUsage(r.usage) : null
				if (run.signal.aborted) {
					record({ ...base, thread: thread.id, outcome: 'cancelled', escalation: null, durationMs, usage })
					throw new Error('Review cancelled.')
				}
				if (r.error) {
					record({ ...base, thread: thread.id, outcome: r.timedOut ? 'timeout' : 'error', escalation: null, durationMs, usage, error: r.error })
					throw new Error(`${assignment} ${r.timedOut ? 'timed out' : 'failed'} (thread ${thread.id}): ${r.error}`)
				}
				const verdict = /VERDICT:\s*(approve|changes_requested)/i.exec(r.text)?.[1]?.toLowerCase() as 'approve' | 'changes_requested' | undefined
				record({ ...base, thread: thread.id, outcome: verdict ?? 'unknown', escalation: null, durationMs, usage })
				if (verdict) run.archive = thread
				return `${assignment} (${config.reviewerEffort}) · thread ${thread.id} · ${formatDuration(durationMs)}\nUsage: ${usage ?? 'unavailable'}\nVerdict: ${verdict ?? 'unknown'}\n\n${r.text.trim()}\n\nWeigh each finding yourself; do not start another review round for the same change.`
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
			const examples = await examplesFor(ctx.tools, lead)
			const own: LedgerEntry[] = []
			try {
				for (const line of readFileSync(ledgerFile, 'utf8').split('\n')) {
					if (!line) continue
					const e = JSON.parse(line) as LedgerEntry
					if (e.lead === lead) own.push(e)
				}
			} catch {}
			const lines = [
				`Lead: ${await activeLead(ctx.thread)}`,
				`Exhausted providers: ${[...await quota()].join(', ') || 'none reported'}`,
				`Sidekick tiers (default ${config.defaultTier}): ${config.tiers.map((t) => `${t.name}=${t.model}${t.effort ? ` (${t.effort})` : ''}`).join(', ')}`,
				`Router: ${config.decisionModel === 'none' ? 'rules only' : config.decisionModel} · compact at ${Math.round(config.switchContextTokens / 1000)}k tokens · cache cold after ${config.cacheColdMinutes}m`,
				`Preferred reviewer: ${config.reviewerModel} (${config.reviewerEffort})`,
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
				`Learned outcomes (${examples.length} delegations, local and private project history):`,
				...Object.entries(tierStats(examples)).map(([t, c]) => `- ${t}: ${c.n} · success ${c.success}, partial ${c.partial}, failed ${c.failed} · too weak ${c.too_weak}, right ${c.right}, overkill ${c.overkill} · steered ${c.steered}`),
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
