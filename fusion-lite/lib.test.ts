import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PluginAPI, PluginToolContext, PluginToolDefinition, PluginTools, ThreadMessage } from '@ampcode/plugin'
import plugin from './index'
import { historyContent, historyExamples, precedentStore } from './learning'
import { DEFAULTS, exhaustedProviders, nearestAvailable, precedents, ruleCredit, nextAvailableAbove, parseReport, parseRouting, planSwitch, resolveConfig, routingBlocker, ruleVerdict, sumUsage, workerProgress } from './lib'

describe('worker progress', () => {
	test('the lead can collect a linked report once across turns even if archiving fails', async () => {
		const cacheDirectory = mkdtempSync(join(tmpdir(), 'fusion-test-'))
		const tools = new Map<string, PluginToolDefinition['execute']>()
		const reply = Promise.withResolvers<ThreadMessage>()
		let submitted = false
		let archiveFailed = false
		const worker = {
			id: 'T-worker', messages: async () => [], waitForResponse: () => reply.promise,
			state: { get: async () => 'idle' },
			appendUserMessage: async () => { submitted = true },
			cancel: async () => { throw new Error('Unexpected cancellation') },
		}
		let end!: (event: { thread: { id: string }; status: 'done' }) => Promise<{ action: string; userMessage: string }>
		const amp = {
			system: { cacheDirectory, ampURL: 'https://amp.example' },
			configuration: { get: async () => ({}), subscribe() {} }, logger: { log() {} },
			$: async (strings: TemplateStringsArray, ...args: string[]) => {
				if (String.raw(strings, ...args) === 'amp threads archive T-worker') {
					archiveFailed = true
					throw new Error('Archive unavailable')
				}
				return { stdout: chatgpt }
			},
			createAgent: () => ({ createThread: async () => worker }),
			registerAgentMode() {}, registerCommand() {}, onDispose() {},
			on(name: string, callback: typeof end) { if (name === 'agent.end') end = callback },
			registerTool(tool: PluginToolDefinition) { tools.set(tool.name, tool.execute) },
		} as unknown as PluginAPI
		const thread = { id: 'T-lead', agent: async () => ({ definition: { mode: 'lead' } }), createQuickAction() {} }
		const ctx = { thread, signal: new AbortController().signal } as unknown as PluginToolContext
		try {
			await plugin(amp)
			const notice = String(await tools.get('fusion_review')!({ intent: 'Check changes', reason: 'Concurrency' }, ctx))
			expect(submitted).toBe(true)
			expect(notice).toContain('](https://amp.example/threads/T-worker)')
			const runId = /runId: ([\da-f-]+)/i.exec(notice)![1]
			const continuation = await end({ thread, status: 'done' })
			expect(continuation.action).toBe('continue')
			expect(continuation.userMessage).toContain(runId)
			reply.resolve({ role: 'assistant', id: 1, content: [{ type: 'text', text: 'VERDICT: approve' }] })
			const wait = tools.get('fusion_wait')!
			expect(await wait({ runId }, ctx)).toContain('VERDICT: approve')
			expect(archiveFailed).toBe(true)
			await expect(wait({ runId }, ctx)).rejects.toThrow('No pending')
		} finally {
			rmSync(cacheDirectory, { recursive: true, force: true })
		}
	})

	const archiveFixture = async (scripts: string[][]) => {
		const cacheDirectory = mkdtempSync(join(tmpdir(), 'fusion-test-'))
		const tools = new Map<string, PluginToolDefinition['execute']>()
		const events: string[] = []
		let workerCount = 0
		const busy = new Set<string>()
		let failCreation = false
		const amp = {
			system: { cacheDirectory, ampURL: 'https://amp.example' },
			configuration: { get: async () => ({ 'fusionLite.decisionModel': 'none', 'fusionLite.tiers': [
				{ name: 'first', model: 'test/first' }, { name: 'second', model: 'test/second' },
			] }), subscribe() {} },
			logger: { log() {} },
			$: async (strings: TemplateStringsArray, ...args: string[]) => {
				const command = String.raw(strings, ...args)
				if (command.startsWith('amp threads archive ')) events.push(`${command.slice('amp threads archive '.length)}: archived`)
				return { stdout: chatgpt, exitCode: 0 }
			},
			createAgent: () => ({ createThread: async () => {
				if (failCreation) { failCreation = false; throw new Error('creation failed') }
				const replies = scripts[workerCount++]!
				const id = `T-worker-${workerCount}`
				events.push(`${id}: created`)
				return {
					id, messages: async () => [], state: { get: async () => busy.has(id) ? 'running' : 'idle' },
					waitForResponse: async () => ({ role: 'assistant' as const, id: 1, content: [{ type: 'text' as const, text: replies.shift()! }] }),
					appendUserMessage: async ({ content }: { content: string }) => { events.push(`${id}: ${content.includes('Write a handoff') ? 'handoff' : 'task'}`) },
				}
			} }),
			registerAgentMode() {}, registerCommand() {}, onDispose() {}, on() {},
			registerTool(tool: PluginToolDefinition) { tools.set(tool.name, tool.execute) },
		} as unknown as PluginAPI
		const thread = { id: 'T-lead', agent: async () => ({ definition: { mode: 'lead' } }), addLabels: async () => {}, createQuickAction() {} }
		const ctx = { thread, signal: new AbortController().signal } as unknown as PluginToolContext
		await plugin(amp)
		const start = async (name: string, input: Record<string, unknown>) => {
			const notice = String(await tools.get(name)!(input, ctx))
			const runId = /runId: ([\da-f-]+)/i.exec(notice)?.[1]
			expect(runId).toBeDefined()
			return { notice, runId: runId! }
		}
		return {
			events, start, busy,
			wait: (runId: string) => tools.get('fusion_wait')!({ runId }, ctx),
			failNextCreation: () => { failCreation = true },
			close: () => rmSync(cacheDirectory, { recursive: true, force: true }),
		}
	}

	test.each(['approve', 'changes_requested'])('archives the review only when collected: %s', async verdict => {
		const f = await archiveFixture([[`VERDICT: ${verdict}`]])
		try {
			const { notice, runId } = await f.start('fusion_review', { intent: 'Check changes', reason: 'Concurrency' })
			expect(notice).toContain('](https://amp.example/threads/T-worker-1)')
			// Let the already-resolved response finish before the lead collects it.
			await new Promise(resolve => setTimeout(resolve, 0))
			expect(f.events).not.toContain('T-worker-1: archived')
			expect(await f.wait(runId)).toContain(`VERDICT: ${verdict}`)
			expect(f.events.filter(e => e.endsWith(': archived'))).toEqual(['T-worker-1: archived'])
		} finally { f.close() }
	})

	test('archives only idle, completed workers when reports arrive out of order', async () => {
		const f = await archiveFixture([
			['STATUS: done\nESCALATION: none'], ['Review incomplete'], ['STATUS: blocked\nESCALATION: missing access'], ['VERDICT: approve'],
		])
		try {
			const scout = await f.start('fusion_delegate', { task: 'Investigate', reason: 'Read only', readOnly: true, tier: 'second' })
			const review = await f.start('fusion_review', { intent: 'Review', reason: 'Risk' })
			expect(await f.wait(review.runId)).toContain('Review incomplete')
			const blocked = await f.start('fusion_delegate', { task: 'Investigate access', reason: 'Read only', readOnly: true, tier: 'second' })
			expect(await f.wait(blocked.runId)).toContain('STATUS: blocked')
			const busy = await f.start('fusion_review', { intent: 'Review again', reason: 'Risk' })
			f.busy.add('T-worker-4')
			expect(await f.wait(busy.runId)).toContain('VERDICT: approve')
			expect(f.events.filter(e => e.endsWith(': archived'))).toEqual([])
			expect(await f.wait(scout.runId)).toContain('STATUS: done')
			expect(f.events.filter(e => e.endsWith(': archived'))).toEqual(['T-worker-1: archived'])
		} finally { f.close() }
	})

	test('keeps a reusable writer until a different writer replaces it after handoff', async () => {
		const done = 'STATUS: done\nESCALATION: none'
		const f = await archiveFixture([[done, done, `Summary of previous work\n${done}`, `Summary of previous work\n${done}`], [done]])
		try {
			const first = await f.start('fusion_delegate', { task: 'Write', reason: 'Implementation', tier: 'first' })
			await f.wait(first.runId)
			const reuse = await f.start('fusion_delegate', { task: 'Follow up', reason: 'Implementation', tier: 'first' })
			expect(reuse.notice).toContain('](https://amp.example/threads/T-worker-1)')
			await f.wait(reuse.runId)
			expect(f.events).not.toContain('T-worker-1: archived')
			f.failNextCreation()
			await expect(f.start('fusion_delegate', { task: 'Failed switch', reason: 'Implementation', tier: 'second' })).rejects.toThrow('creation failed')
			expect(f.events).not.toContain('T-worker-1: archived')
			const replacement = await f.start('fusion_delegate', { task: 'Switch', reason: 'Implementation', tier: 'second' })
			expect(replacement.notice).toContain('](https://amp.example/threads/T-worker-2)')
			await f.wait(replacement.runId)
			expect(f.events).toContain('T-worker-1: handoff')
			expect(f.events.lastIndexOf('T-worker-1: handoff')).toBeLessThan(f.events.indexOf('T-worker-2: created'))
			expect(f.events.filter(e => e.endsWith(': archived'))).toEqual(['T-worker-1: archived'])
			expect(f.events.indexOf('T-worker-2: created')).toBeLessThan(f.events.indexOf('T-worker-1: archived'))
		} finally { f.close() }
	})

	const status = (text: string): ThreadMessage => ({ role: 'assistant', id: text, content: [
		{ type: 'tool_use', name: 'set_thread_status', id: text, input: { status: text } },
	] })

	test('a reused worker shows the current task until its first status, then only the latest update', () => {
		const messages: ThreadMessage[] = [
			status('Previous task'),
			{ role: 'user', id: 2, content: [{ type: 'text', text: '[fusion:01234567]\nPrivate handoff' }] },
		]
		expect(workerProgress('Scout', 'Check imports', messages)).toBe('Scout · Check imports')
		messages.push(status('Reading files'), status('Running checks'))
		expect(workerProgress('Scout', 'Check imports', messages)).toBe('Scout · Running checks')
	})

	test('keeps whole words within the button limit', () => {
		const messages = [status('Running worker formatting tests')]
		expect(workerProgress('Scout', '', messages)).toBe('Scout · Running worker formatting tests')
		expect(workerProgress('Reviewer', '', messages)).toBe('Reviewer · Running worker formatting…')
		expect(workerProgress('Sidekick', 'a'.repeat(40), [])).toBe('Sidekick · Working')
	})

	test('describes activity without exposing tool syntax, arguments, results or private text', () => {
		const body = workerProgress('Reviewer', 'Review changes', [
			{ role: 'assistant', id: 1, content: [
				{ type: 'thinking', thinking: 'private thoughts' },
				{ type: 'tool_use', name: 'shell_command', id: 'a', input: { command: 'private input' } },
			] },
			{ role: 'user', id: 2, content: [{ type: 'tool_result', toolUseID: 'a', status: 'done', output: 'private output' }] },
		])
		expect(body).toBe('Reviewer · Running a command')
	})
})

// Shape copied from real `amp config model-providers check-access` output (trimmed).
const chatgpt = JSON.stringify({
	ok: true,
	modelRouting: { kind: 'model-provider', modelProviderName: 'ChatGPT', connectionType: 'model_provider_chatgpt' },
})

describe('billing guard', () => {
	test('a zero limit blocks only its provider until reset, even when another window has quota', () => {
		const now = Date.parse('2026-12-18T16:00Z')
		const claude = '**Claude Subscription:** 5-hour limit 0% remaining, resets in 2 hours (2026-12-18T18:00Z); weekly limit 39% remaining'
		const chat = '**ChatGPT Subscription "Personal":** weekly limit 10% remaining, resets in 3 days (2026-12-21T16:00Z)'
		expect([...exhaustedProviders(`${claude}\n${chat}`, now)]).toEqual(['anthropic'])
		expect([...exhaustedProviders(`${claude}\n${chat.replace('10%', '0%')}`, now + 7200000)]).toEqual(['openai'])
		expect(exhaustedProviders(`${claude}\n**Claude Subscription "Work":** usage temporarily unavailable`, now).size).toBe(0)
		expect(exhaustedProviders('', now).size).toBe(0)
	})

	test('subscription routing passes even when paid fallback is blocked', () => {
		const r = parseRouting('openai/gpt-6.1-terra', 'Warning: noise before JSON\n' + chatgpt)
		expect(r.billing).toBe('subscription')
		expect(routingBlocker(r, false)).toBeNull()
	})

	test('own API key and Amp credits are refused unless paid fallback is allowed', () => {
		const key = parseRouting('openai/x', JSON.stringify({ ok: true, modelRouting: { kind: 'model-provider', modelProviderName: 'Work key', connectionType: 'model_provider_openai' } }))
		const amp = parseRouting('openai/x', JSON.stringify({ ok: true, modelRouting: { kind: 'amp' } }))
		expect(key.billing).toBe('own-api-key')
		expect(amp.billing).toBe('amp-credits')
		expect(routingBlocker(key, false)).toContain('pay per token')
		expect(routingBlocker(amp, false)).toContain('Amp credits')
		expect(routingBlocker(key, true)).toBeNull()
		expect(routingBlocker(amp, true)).toBeNull()
	})

	test('a failed or unparseable check blocks even with paid fallback allowed', () => {
		expect(routingBlocker(parseRouting('a/b', 'Error: not signed in'), true)).toContain('not signed in')
		const failed = parseRouting('a/b', JSON.stringify({ ok: false, error: 'usage limit', modelRouting: { kind: 'model-provider', connectionType: 'model_provider_chatgpt' } }))
		expect(routingBlocker(failed, true)).toContain('usage limit')
	})
})

describe('parseReport', () => {
	test('reads trailing status and escalation, case-insensitively', () => {
		const r = parseReport('Changed src/a.ts.\nTests: 12 passed.\nstatus: Needs_Decision\nESCALATION: Should the cache be per-user?')
		expect(r.status).toBe('needs_decision')
		expect(r.escalation).toBe('Should the cache be per-user?')
	})

	test('"none" escalation is null; a STATUS mention mid-sentence is not a status line', () => {
		expect(parseReport('STATUS: done\nESCALATION: none').escalation).toBeNull()
		expect(parseReport('I set the STATUS: blocked flag in the enum.').status).toBe('unknown')
	})
})

describe('resolveConfig', () => {
	test('flat keys override defaults; invalid values fall back with a warning', () => {
		const { config, warnings } = resolveConfig({
			'fusionLite.reviewerModel': 'openai/gpt-6-sol',
			'fusionLite.reviewerEffort': 'turbo',
			'fusionLite.timeoutMinutes': 0,
			'fusionLite.allowPaidFallback': 'yes',
		})
		expect(config.reviewerModel).toBe('openai/gpt-6-sol')
		expect(config.reviewerEffort).toBe(DEFAULTS.reviewerEffort)
		expect(config.timeoutMinutes).toBe(DEFAULTS.timeoutMinutes)
		expect(config.allowPaidFallback).toBe(false)
		expect(warnings).toHaveLength(3)
	})

	test('nested fusionLite object works and flat keys win over it', () => {
		const { config } = resolveConfig({ fusionLite: { leadEffort: 'xhigh', maxParallel: 5 }, 'fusionLite.maxParallel': 2 })
		expect(config.leadEffort).toBe('xhigh')
		expect(config.maxParallel).toBe(2)
	})
})

test('sumUsage treats null cache counts as zero and lists models once', () => {
	const u = sumUsage([
		{ model: 'm', inputTokens: 1, outputTokens: 2, cacheCreationInputTokens: null, cacheReadInputTokens: 10 },
		undefined,
		{ model: 'm', inputTokens: 3, outputTokens: 4, cacheCreationInputTokens: 5, cacheReadInputTokens: null },
	])
	expect(u).toEqual({ inputTokens: 4, outputTokens: 6, cacheCreationInputTokens: 5, cacheReadInputTokens: 10, inferences: 2, models: ['m'] })
})

describe('tiers config', () => {
	test('custom tiers replace defaults; a defaultTier not among them falls back to the first tier', () => {
		const { config, warnings } = resolveConfig({ fusionLite: { tiers: [{ name: 'a', model: 'x/a', effort: 'low', pushback: false }, { name: 'b', model: 'x/b', effort: 'high' }] } })
		expect(config.tiers.map((t) => [t.name, t.pushback])).toEqual([['a', false], ['b', true]])
		expect(resolveConfig({ fusionLite: { tiers: [{ name: 'a', model: 'x/a' }, { name: 'b', model: 'x/b', effort: 'default' }] } }).config.tiers.map((t) => t.effort)).toEqual([undefined, undefined])
		expect(config.defaultTier).toBe('a')
		expect(warnings).toHaveLength(1)
	})

	test('duplicate tier names or a bad effort reject the whole list', () => {
		expect(resolveConfig({ fusionLite: { tiers: [{ name: 'a', model: 'x/a', effort: 'low' }, { name: 'a', model: 'x/b', effort: 'low' }] } }).config.tiers).toEqual(DEFAULTS.tiers)
		expect(resolveConfig({ fusionLite: { tiers: [{ name: 'a', model: 'x/a', effort: 'fast' }] } }).config.tiers).toEqual(DEFAULTS.tiers)
	})

	test('only integer speed ratings from 1 to 10 reach the router config', () => {
		const tiers = [1, 10, 0, 11, 5.5, '7', undefined].map((speed, i) => ({ name: i ? `test-${i}` : 'terra', model: `test/model-${i}`, speed }))
		const { config, warnings } = resolveConfig({ fusionLite: { tiers } })
		expect(config.tiers.map((t) => [t.model, t.speed])).toEqual(tiers.map((t, i) => [t.model, i < 2 ? t.speed : undefined]))
		expect(warnings).toHaveLength(4)
	})
})

describe('planSwitch', () => {
	const tiers = DEFAULTS.tiers
	const cfg = { switchContextTokens: 100_000, cacheColdMinutes: 5 }
	const now = 1_000_000_000
	const warm = { tier: 'terra', contextTokens: 40_000, lastActiveAt: now - 60_000 }

	test('warm cache: same tier reuses, a downgrade waits, an escalation hands off anyway', () => {
		expect(planSwitch(warm, 'terra', tiers, now, cfg).action).toBe('reuse')
		const down = planSwitch(warm, 'luna', tiers, now, cfg)
		expect(down).toMatchObject({ action: 'reuse', tier: 'terra' })
		expect(planSwitch(warm, 'sol', tiers, now, cfg)).toMatchObject({ action: 'handoff', tier: 'sol' })
	})

	test('cold cache makes a downgrade free; the boundary is inclusive', () => {
		expect(planSwitch({ ...warm, lastActiveAt: now - 5 * 60_000 }, 'luna', tiers, now, cfg)).toMatchObject({ action: 'handoff', tier: 'luna' })
		expect(planSwitch({ ...warm, lastActiveAt: now - 5 * 60_000 + 1 }, 'luna', tiers, now, cfg).action).toBe('reuse')
	})

	test('a large context compacts even on the same tier', () => {
		expect(planSwitch({ ...warm, contextTokens: 100_000 }, 'terra', tiers, now, cfg)).toMatchObject({ action: 'handoff', tier: 'terra' })
		expect(planSwitch({ ...warm, contextTokens: 99_999 }, 'terra', tiers, now, cfg).action).toBe('reuse')
	})

	test('no sidekick, or one on a tier that no longer exists, starts fresh', () => {
		expect(planSwitch(undefined, 'luna', tiers, now, cfg).action).toBe('new')
		expect(planSwitch({ ...warm, tier: 'removed' }, 'luna', tiers, now, cfg).action).toBe('new')
	})
})

test('ruleVerdict: done accepts, a question goes to the lead, anything short of done escalates', () => {
	expect(ruleVerdict('done')).toBe('accept')
	expect(ruleVerdict('needs_decision')).toBe('reclaim')
	expect(['partial', 'blocked', 'unknown'].map((s) => ruleVerdict(s as any))).toEqual(['escalate', 'escalate', 'escalate'])
})

describe('availability', () => {
	const tiers = DEFAULTS.tiers
	test('the nearest available tier wins, stronger on a tie; none available gives undefined', () => {
		// ChatGPT out: only Claude tiers (haiku, sonnet) remain.
		const claude = new Set(['haiku', 'sonnet'])
		expect(nearestAvailable(tiers, claude, 'terra')).toBe('sonnet')
		expect(nearestAvailable(tiers, claude, 'luna')).toBe('haiku')
		expect(nearestAvailable(tiers, claude, 'astra')).toBe('sonnet')
		expect(nearestAvailable(tiers, new Set(), 'terra')).toBeUndefined()
	})

	test('escalation skips unavailable tiers and stops at the top', () => {
		const noOpenAI = new Set(['haiku', 'sonnet'])
		expect(nextAvailableAbove(tiers, noOpenAI, 'haiku')?.name).toBe('sonnet')
		expect(nextAvailableAbove(tiers, noOpenAI, 'sonnet')).toBeUndefined()
		expect(nextAvailableAbove(tiers, new Set(tiers.map((t) => t.name)), 'terra')?.name).toBe('sonnet')
	})
})

describe('learning', () => {
	test('a corrected outcome replaces the same stored record without changing its task', () => {
		const e = { key: '0ca4766c', tier: 'sonnet', model: 'anthropic/claude-sonnet-5-5', brief: 'Fix `merge()`\n```test``` output', outcome: 'success' as const, fit: 'right' as const, steered: false, at: '2026-12-18' }
		const other = { ...e, key: 'c7d94a3e' }
		const first = historyExamples(historyContent([], [e, other]))
		expect(first).toEqual([e, other])
		const corrected = { ...e, outcome: 'partial' as const, steered: true }
		expect(historyExamples(historyContent(first, [corrected]))).toEqual([corrected, other])
	})

	test('a formerly private source is skipped even if search still returns it', async () => {
		const row = { key: '0ca4766c', tier: 'luna', model: 'openai/gpt-6-luna', brief: 'Verify interval overlap', outcome: 'success' as const, fit: 'right' as const, steered: false, at: '2026-12-18' }
		const source = 'T-source'
		const amp = {
			$: async () => ({ exitCode: 128, stderr: 'not a git repository' }),
			system: { user: { id: 'user' }, workspaceRoot: null },
			threads: { get: () => ({ labels: async () => ['fl-a-12345678-1234-4234', 'fl-b--8234-123456789abc'] }) },
		} as unknown as PluginAPI
		let whoCanOpen = 'same as the thread: only the thread owner'
		const tools: PluginTools = { call: async (name, input) => {
			if (name === 'get_thread_status') return { metadata: { viewerOwnsThread: true, visibility: 'private', sharedUserIDs: [] } }
			if (name === 'find_thread') return { threads: [{ id: source }] }
			if (name === 'artifact' && input.artifact_id === '12345678-1234-4234-8234-123456789abc') {
				return { thread_id: source, who_can_open: whoCanOpen, content: historyContent([], [row]) }
			}
			throw new Error(`Unexpected tool: ${name}`)
		} }
		const store = precedentStore(amp)
		expect(await store.read(tools, 'T-reader')).toEqual([row])
		whoCanOpen = 'anyone with the link'
		expect(await store.read(tools, 'T-reader')).toEqual([])
	})

	test('precedents rank by shared vocabulary and drop unrelated tasks', () => {
		const mk = (key: string, brief: string) => ({ key, brief, tier: 'terra', model: 'openai/gpt-6.1-terra', outcome: 'success' as const, fit: 'right' as const, steered: false, at: '' })
		const data = [mk('1', 'Fix flaky websocket reconnect race in client.ts'), mk('2', 'Rename sub to subtract in math.ts'), mk('3', 'Update README wording')]
		const got = precedents('Investigate websocket reconnect race condition', data)
		expect(got.map((e) => e.key)).toEqual(['1'])
	})

	test('credit: escalation or reclaim blames the tier; a lead redo is partial; clean done is right', () => {
		expect(ruleCredit({ status: 'done', verdict: 'rules: accept', escalated: true, leadRedid: false })).toEqual({ outcome: 'failed', fit: 'too_weak' })
		expect(ruleCredit({ status: 'blocked', verdict: 'jev: reclaim 72%', escalated: false, leadRedid: false }).fit).toBe('too_weak')
		expect(ruleCredit({ status: 'done', verdict: 'accept', escalated: false, leadRedid: true }).outcome).toBe('partial')
		expect(ruleCredit({ status: 'done', verdict: 'accept', escalated: false, leadRedid: false })).toEqual({ outcome: 'success', fit: 'right' })
	})
})
