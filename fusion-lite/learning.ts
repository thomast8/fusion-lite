import { createHash } from 'node:crypto'
import type { PluginAPI, PluginThread, PluginTools } from '@ampcode/plugin'
import type { Example } from './lib'

const title = 'Fusion Lite precedents'
const ownerOnly = 'same as the thread: only the thread owner'
const limit = 40

interface History {
	artifact_id: string
	thread_id: string
	revision: number
	who_can_open: string
	content: string
}

export function historyExamples(content: string): Example[] {
	const json = /\n```json\n([^\n]+)\n```\s*$/.exec(content)?.[1]
	if (!json) return []
	const examples: unknown = JSON.parse(json)
	return Array.isArray(examples) ? examples.filter((e): e is Example =>
		e && /^[a-f0-9]{8}$/.test(e.key) && typeof e.tier === 'string' && typeof e.model === 'string' &&
		['success', 'partial', 'failed'].includes(e.outcome) && ['too_weak', 'right', 'overkill'].includes(e.fit) &&
		typeof e.steered === 'boolean' && typeof e.brief === 'string' && e.brief.length <= 600 && typeof e.at === 'string',
	).slice(-limit) : []
}

export function historyContent(existing: Example[], changes: Example[]): string {
	const rows = new Map([...existing, ...changes].map(e => [e.key, e]))
	return 'Fusion Lite recorded these routing examples at the end of this lead’s turns. This owner-only history follows the lead thread’s sharing settings. The task excerpts and outcomes help the router compare similar work later.\n\n```json\n' +
		JSON.stringify([...rows.values()].slice(-limit)).replaceAll('`', '\\u0060') + '\n```\n'
}

export function precedentStore(amp: PluginAPI) {
	let scope: Promise<string | null> | undefined
	const scopeLabel = () => scope ??= (async () => {
		if (!amp.system.user) return null
		const root = amp.system.workspaceRoot
		const cwd = root ? amp.helpers.filePathFromURI(root) : process.cwd()
		const git = await amp.$`git -C ${cwd} rev-parse --is-inside-work-tree`
		let project = 'no-project'
		if (git.exitCode === 0) {
			const remote = await amp.$`git -C ${cwd} config --get remote.origin.url`
			if (remote.exitCode !== 0 || !remote.stdout.trim()) return null
			const result = await amp.$`amp projects get ${remote.stdout.trim()} --json`
			if (result.exitCode !== 0) return null
			const id = JSON.parse(result.stdout).id
			if (typeof id !== 'string' || !id) return null
			project = id
		} else if (!git.stderr.includes('not a git repository')) {
			return null
		}
		return `fl-history-${createHash('sha256').update(`${amp.system.user.id}:${project}`).digest('hex').slice(0, 20)}`
	})().catch(() => null)

	const read = async (tools: PluginTools, artifact: string, thread: string) => {
		const result = await tools.call('artifact', { action: 'read', artifact_id: artifact }) as History
		return result.thread_id === thread && result.who_can_open === ownerOnly ? result : null
	}
	const privateLead = async (tools: PluginTools, lead: string) => {
		const { metadata } = await tools.call('get_thread_status', { thread: lead }) as {
			metadata?: { viewerOwnsThread?: boolean; visibility?: string; sharedUserIDs?: string[] }
		}
		return metadata?.viewerOwnsThread && metadata.visibility === 'private' && metadata.sharedUserIDs?.length === 0
	}

	return {
		async save(tools: PluginTools, lead: PluginThread, changes: Example[]) {
			const marker = await scopeLabel()
			if (!marker || !await privateLead(tools, lead.id)) return
			const { artifacts } = await tools.call('artifact', { action: 'list' }) as { artifacts: { artifact_id: string; title: string }[] }
			const match = artifacts.find(a => a.title === title)
			const previous = match ? await read(tools, match.artifact_id, lead.id) : null
			if (match && !previous) return
			const saved = await tools.call('artifact', {
				action: 'publish',
				...(previous ? { artifact_id: previous.artifact_id, base_revision: previous.revision } : { title, kind: 'document' }),
				content: historyContent(previous ? historyExamples(previous.content) : [], changes),
			}) as History
			if (saved.who_can_open !== ownerOnly || !/^[0-9a-f-]{36}$/.test(saved.artifact_id)) throw new Error('Precedent history was not saved as an owner-only artifact')
			const [first, second] = [saved.artifact_id.slice(0, 18), saved.artifact_id.slice(18)]
			const labels = await lead.labels()
			const pointer = [marker, `fl-a-${first}`, `fl-b-${second}`]
			if (!pointer.every(l => labels.includes(l))) {
				await lead.setLabels([...labels.filter(l => !/^fl-[ab]-[0-9a-f-]{18}$/.test(l)), ...pointer])
			}
		},
		async read(tools: PluginTools, lead: string): Promise<Example[]> {
			const marker = await scopeLabel()
			if (!marker || !await privateLead(tools, lead)) return []
			const { threads } = await tools.call('find_thread', { query: `label:${marker} author:me visibility:private`, limit: 20 }) as { threads: { id: `T-${string}` }[] }
			const histories = await Promise.all(threads.map(async ({ id }) => {
				try {
					const labels = await amp.threads.get(id).labels()
					const a = labels.find(l => /^fl-a-[0-9a-f-]{18}$/.test(l))
					const b = labels.find(l => /^fl-b-[0-9a-f-]{18}$/.test(l))
					const history = a && b ? await read(tools, a.slice(5) + b.slice(5), id) : null
					return history ? historyExamples(history.content) : []
				} catch {
					amp.logger.log(`Could not read Fusion Lite precedent history on ${id}`)
					return []
				}
			}))
			return histories.flat()
		},
	}
}
