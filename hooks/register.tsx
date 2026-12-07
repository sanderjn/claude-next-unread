import { atom, read, update } from 'claude-code'
import type { EngineInterface, HttpInit, Register } from 'claude-code'

import type { Unread } from '../types'

type Marker = Pick<Unread, 'at' | 'kind' | 'projectId'> & { title?: string }
type AppSession = {
  title?: string
  isArchived?: boolean
  lastFocusedAt?: number
  remoteControlSpawn?: { projectThreadChild?: boolean }
}
type Coordinator = {
  id?: string
  title?: string
  unread?: boolean
  worker_status?: string
  last_event_at?: string
}
type Paths = { id: string; org: string; markers: string; sessions: string }

// what Option+L types on a US or Dutch Mac keyboard
const OPTION_L = '¬'
const LINK = 'claude://claude.ai/epitaxy/'
// the app's own unread dot in the sidebar
const DOT = '#fbb136'
const POLL_MS = 1000
const DOUBLE_PRESS_MS = 400
// a project's main thread runs in the cloud, so its read state comes from there
const SESSIONS_API = 'https://api.anthropic.com/v1/code/sessions'
const COORDINATORS = `${SESSIONS_API}?tags=hearth-overview&statuses=active&limit=50`
const COORDINATOR_TITLE = /^Project coordinator \("(.+)"\)$/s
const PROJECT_POLL_MS = 20_000
const NEWEST_FOCUS = `grep -oh '"lastFocusedAt":[0-9]*' "$0"/local_*.json | cut -d: -f2 | sort -n | tail -1`

const unread = atom({ plugin: 'next-unread', key: 'unread' } as const, [])

let paths: Promise<Paths | null> | undefined
// a coordinator's project link takes its channel id, which only the single-session read carries
const channels = new Map<string, string>()
let isScanning = false
let lastJumpAt = 0

const resolvePaths = async ($: EngineInterface): Promise<Paths | null> => {
  const id = await $.env.get('CLAUDE_CODE_HOST_SESSION_ID')
  const home = await $.env.get('HOME')
  const account = await $.env.get('CLAUDE_CODE_ACCOUNT_UUID')
  const org = await $.env.get('CLAUDE_CODE_ORGANIZATION_UUID')

  if (!id || !home || !account || !org) {
    return null
  }

  return {
    id,
    org,
    markers: `${home}/.claude/next-unread/${org}`,
    sessions: `${home}/Library/Application Support/Claude/claude-code-sessions/${account}/${org}`,
  }
}

const locate = ($: EngineInterface) => {
  paths ??= resolvePaths($)

  return paths
}

const json = async <T,>($: EngineInterface, path: string): Promise<T | null> => {
  try {
    return JSON.parse(await $.fs.read(path)) as T
  } catch {
    return null
  }
}

const drop = ($: EngineInterface, at: Paths, sessionId: string) =>
  $.process.run(['rm', '-f', `${at.markers}/${sessionId}.json`])

const isNewestFocus = async ($: EngineInterface, at: Paths) => {
  const own = await json<AppSession>($, `${at.sessions}/${at.id}.json`)
  const newest = await $.process.run(['sh', '-c', NEWEST_FOCUS, at.sessions])

  return own?.lastFocusedAt !== undefined && Number(newest.stdout.trim()) === own.lastFocusedAt
}

// a thread a project started reports back to that project, so it never waits on you
const isProjectChild = (app: AppSession | null) => app?.remoteControlSpawn?.projectThreadChild === true

const isOnScreen = async ($: EngineInterface, at: Paths) => {
  try {
    const answer = await $.mcp.call('ccd_window', 'get_window_layout')
    const layout =
      answer.structuredContent ?? JSON.parse(answer.content.map(block => block.text ?? '').join(''))
    const shown = (layout as { this_session?: { on_screen?: unknown } }).this_session?.on_screen

    if (!answer.isError && typeof shown === 'boolean') {
      return shown
    }
  } catch {
    // the app's window server is not reachable from every host
  }

  return isNewestFocus($, at)
}

const flag = async ($: EngineInterface, kind: Marker['kind']) => {
  try {
    const at = await locate($)

    if (at === null || isProjectChild(await json<AppSession>($, `${at.sessions}/${at.id}.json`))) {
      return
    }

    if (await isOnScreen($, at)) {
      return
    }

    const marker: Marker = { at: await $.clock.now(), kind }
    await $.fs.write(`${at.markers}/${at.id}.json`, JSON.stringify(marker))
  } catch {
    // bookkeeping never gets in the way of the turn
  }
}

const clear = async ($: EngineInterface) => {
  try {
    const at = await locate($)

    if (at !== null) {
      await drop($, at, at.id)
    }
  } catch {
    // bookkeeping never gets in the way of the turn
  }
}

const markerFiles = async ($: EngineInterface, at: Paths) => {
  const entries = await $.fs.list(at.markers).catch(() => [])

  return entries.flatMap(entry =>
    entry.kind === 'file' && entry.name.endsWith('.json') ? [entry.name.slice(0, -'.json'.length)] : [],
  )
}

const projectName = (title = '') => (COORDINATOR_TITLE.exec(title)?.[1] ?? title).replace(/\s+/g, ' ').trim()

const waitingKind = (row: Coordinator): Marker['kind'] | undefined => {
  if (row.worker_status === 'requires_action') {
    return 'question'
  }

  return row.unread === true && row.worker_status !== 'running' ? 'reply' : undefined
}

const channelOf = async ($: EngineInterface, at: Paths, sessionId: string, request: HttpInit) => {
  const known = channels.get(sessionId) ?? (await json<Marker>($, `${at.markers}/${sessionId}.json`))?.projectId

  if (known?.startsWith('chan_')) {
    channels.set(sessionId, known)

    return known
  }

  const answer = await $.http.fetch(`${SESSIONS_API}/${encodeURIComponent(sessionId)}`, request)
  const session = answer.ok
    ? (JSON.parse(answer.text) as { response_shape?: { created_for_hearth_channel_id?: string } }).response_shape
    : undefined
  const channel = session?.created_for_hearth_channel_id

  if (channel) {
    channels.set(sessionId, channel)
  }

  return channel
}

const syncProjects = async ($: EngineInterface) => {
  const at = await locate($)

  if (at === null) {
    return
  }

  // one poll every PROJECT_POLL_MS for all open threads together, not one per thread
  const stamp = `${at.markers}/projects.polled`
  const now = await $.clock.now()
  const polledAt = Number(await $.fs.read(stamp).catch(() => ''))

  if (polledAt > 0 && now - polledAt < PROJECT_POLL_MS) {
    return
  }

  await $.fs.write(stamp, String(now))

  const auth = await $.session.authorize()

  if (auth === null) {
    return
  }

  const request: HttpInit = {
    auth: auth.handle,
    headers: {
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'ccr-byoc-2025-07-29',
      'x-organization-uuid': at.org,
    },
    timeoutMs: 10_000,
  }
  const answer = await $.http.fetch(COORDINATORS, request)

  if (!answer.ok) {
    return
  }

  const rows = (JSON.parse(answer.text) as { data?: Coordinator[] }).data ?? []
  const waiting = new Map<string, Marker>()

  for (const row of rows) {
    const kind = waitingKind(row)
    const projectId = row.id && kind !== undefined ? await channelOf($, at, row.id, request) : undefined

    if (row.id && kind !== undefined && projectId !== undefined) {
      waiting.set(row.id, { at: Date.parse(row.last_event_at ?? '') || now, kind, title: projectName(row.title), projectId })
    }
  }

  for (const sessionId of await markerFiles($, at)) {
    const marker = await json<Marker>($, `${at.markers}/${sessionId}.json`)

    if (marker?.projectId !== undefined && !waiting.has(sessionId)) {
      await drop($, at, sessionId)
    }
  }

  for (const [sessionId, marker] of waiting) {
    const file = `${at.markers}/${sessionId}.json`
    const text = JSON.stringify(marker)

    if ((await $.fs.read(file).catch(() => '')) !== text) {
      await $.fs.write(file, text)
    }
  }
}

const scan = async ($: EngineInterface, at: Paths) => {
  const found: Unread[] = []

  for (const sessionId of await markerFiles($, at)) {
    const marker = await json<Marker>($, `${at.markers}/${sessionId}.json`)

    if (marker === null) {
      continue
    }

    if (marker.projectId !== undefined) {
      found.push({
        sessionId,
        title: marker.title || 'Untitled project',
        at: marker.at,
        kind: marker.kind,
        projectId: marker.projectId,
      })
      continue
    }

    const appFile = `${at.sessions}/${sessionId}.json`
    const app = await json<AppSession>($, appFile)

    if (app === null && (await $.fs.exists(appFile))) {
      continue
    }

    if (app === null || app.isArchived || isProjectChild(app) || (app.lastFocusedAt ?? 0) > marker.at) {
      await drop($, at, sessionId)
      continue
    }

    if (sessionId !== at.id) {
      found.push({ sessionId, title: app.title || 'Untitled', at: marker.at, kind: marker.kind })
    }
  }

  return found.sort((a, b) => a.at - b.at)
}

const refresh = async ($: EngineInterface) => {
  const at = await locate($)

  if (at === null || isScanning) {
    return
  }

  isScanning = true

  try {
    const found = await scan($, at)

    if (JSON.stringify(found) !== JSON.stringify(await read($, unread))) {
      await update($, unread, () => found)
    }
  } finally {
    isScanning = false
  }
}

const jump = async ($: EngineInterface) => {
  const at = await locate($)
  const [target] = await read($, unread)

  if (at === null || target === undefined) {
    return null
  }

  const now = await $.clock.now()

  // the band button's own hotkey and the prompt box can both report one press
  if (now - lastJumpAt < DOUBLE_PRESS_MS) {
    return target
  }

  lastJumpAt = now
  const path = target.projectId === undefined ? target.sessionId : `project/${target.projectId}`
  await $.process.run(['open', `${LINK}${path}`])
  await update($, unread, list => list.filter(one => one.sessionId !== target.sessionId))
  await drop($, at, target.sessionId)

  return target
}

export const register: Register = (on, options) => {
  const key = typeof options.key === 'string' ? options.key : OPTION_L
  const isTypable = /^[0-9a-z]$/i.test(key)
  const hotkey = /^[0-9a-z]$/.test(key) ? key : undefined
  const hint = key === OPTION_L ? ' ⌥L' : key === '' ? '' : ` (${key})`

  on('session.start', async ($, e, next) => {
    if ((await locate($)) !== null) {
      await $.command.register({
        name: 'next-unread',
        description: 'Jump to the next unread thread',
      })
      $.clock.every(POLL_MS, () => {
        void syncProjects($).catch(() => {})
        void refresh($).catch(() => {})
      })
      await refresh($).catch(() => {})
      void syncProjects($)
        .then(() => refresh($))
        .catch(() => {})
    }

    return next(e)
  })

  on('command.run', { command: 'next-unread' }, async $ => {
    const target = await jump($)

    return { text: target === null ? 'No unread threads.' : `Jumped to ${target.title}.` }
  })

  on('turn.start', async ($, e, next) => {
    await clear($)

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined && e.reason !== 'aborted') {
      await flag($, 'done')
    }

    return next(e)
  })

  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    await flag($, 'question')

    try {
      return await next(e)
    } finally {
      await clear($)
    }
  })

  on('classic.PermissionRequest', async ($, e, next) => {
    // a question asks for permission too, and already has its own marker
    if (e.tool_name !== 'AskUserQuestion') {
      await flag($, 'permission')
    }

    return next(e)
  })

  on('prompt.edit', async ($, e, next) => {
    if (key === '' || e.inputText !== key || (isTypable && e.text !== '')) {
      return next(e)
    }

    // a letter or digit is typed as usual when nothing is unread; the Option character never is
    const [target] = await read($, unread)

    if (target === undefined && isTypable) {
      return next(e)
    }

    // the prompt box gets its answer before the app switches threads, or the character travels along
    void jump($).catch(() => {})

    return { text: e.text, cursor: e.cursor }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const list = await read($, unread)
    const [first] = list

    if (e.props.hasSurvey || first === undefined) {
      return next(e)
    }

    const { Box, Button, Text } = $.ui.resolve(e)
    const rest = list.length > 1 ? ` (+${list.length - 1} more)` : ''
    const what = {
      done: 'finished',
      question: 'has a question',
      permission: 'needs approval',
      reply: 'replied',
    }[first.kind]

    return (
      <Box>
        <Box marginRight={1}>
          <Text color={DOT}>•</Text>
        </Box>
        <Text>
          {first.title} {what}
          {rest}{' '}
        </Text>
        <Button key="jump" label={`Next unread${hint}`} hotkey={hotkey} variant="primary" onPress={() => jump($)} />
      </Box>
    )
  })
}
