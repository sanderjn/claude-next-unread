import { expect, mock, test } from 'claude-code/testing'

const HOME = '/home/me'
const SELF = 'local_self'
const OTHER = 'local_other'
const MARKERS = `${HOME}/.claude/next-unread/org`
const SESSIONS = `${HOME}/Library/Application Support/Claude/claude-code-sessions/account/org`
const HOST = {
  HOME,
  CLAUDE_CODE_HOST_SESSION_ID: SELF,
  CLAUDE_CODE_ACCOUNT_UUID: 'account',
  CLAUDE_CODE_ORGANIZATION_UUID: 'org',
}
const BAND = {
  hasSurvey: false,
  isWorking: false,
  maxRows: 4,
  bodyColumns: 80,
  scroll: { offset: 0 },
  view: {},
}

const host = (on, { files = {}, env = HOST, isOnScreen = false, coordinators = [] as object[] } = {}) => {
  const disk: Record<string, string> = { ...files }
  const runs: string[][] = []
  const fetches: { url: string; init?: { auth?: string; headers?: Record<string, string> } }[] = []
  const clock = mock.clock(on, { now: 5000 })

  mock.env(on, env)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('classic.PermissionRequest', () => ({}))
  on('prompt.edit', (_, e) => ({ text: e.text + e.inputText, cursor: e.cursor + e.inputText.length }))
  on('ui.render', ($, e) => $.ui.resolve(e).Box({}))
  on('mcp.call', () => ({
    value: {
      content: [{ type: 'text', text: JSON.stringify({ this_session: { on_screen: isOnScreen } }) }],
      isError: false,
    },
  }))
  on('fs.list', (_, e) => ({
    value: Object.keys(disk)
      .filter(path => path.startsWith(`${e.path}/`))
      .map(path => ({
        name: path.slice(e.path.length + 1),
        kind: 'file',
        size: disk[path].length,
        mtimeMs: 0,
        isLink: false,
      })),
  }))
  on('fs.exists', (_, e) => ({ value: e.path in disk }))
  on('fs.read', (_, e) => (e.path in disk ? { value: disk[e.path] } : { deny: `no such file: ${e.path}` }))
  on('fs.write', (_, e) => {
    disk[e.path] = e.text

    return { value: undefined }
  })
  on('process.run', (_, e) => {
    runs.push([...e.argv])

    if (e.argv[0] === 'rm') {
      delete disk[e.argv[2]]
    }

    return { value: { exitCode: 0, stdout: '', stderr: '' } }
  })

  on('session.authorize', () => ({ value: { handle: 'handle', kind: 'bearer' } }))
  on('http.fetch', (_, e) => {
    fetches.push(e)
    const one = /\/sessions\/cse_(\w+)$/.exec(e.url)
    const body = one ? { response_shape: { created_for_hearth_channel_id: `chan_${one[1]}` } } : { data: coordinators }

    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(body) } }
  })

  return { disk, runs, clock, fetches }
}

const coordinator = (projectId: string, fields = {}) => ({
  id: `cse_${projectId}`,
  title: 'Project coordinator ("📅  Planning")',
  unread: true,
  worker_status: 'idle',
  last_event_at: '1970-01-01T00:00:03.000Z',
  ...fields,
})

const waiting = (at: number, lastFocusedAt: number, kind = 'done') => ({
  [`${MARKERS}/${OTHER}.json`]: JSON.stringify({ at, kind }),
  [`${SESSIONS}/${OTHER}.json`]: JSON.stringify({ title: 'Fix the invoices', lastFocusedAt }),
})

const start = $ => $.session.start({ cwd: '/work', surface: 'desktop', isInteractive: true })

for (const surface of ['terminal', 'desktop'] as const) {
  test(`${surface}: the band names the unread thread and its button jumps there`, async ($, on) => {
    const { disk, runs } = host(on, { files: waiting(2000, 1000) })
    await start($)

    const ui = await $.ui.mount({ plugin: 'next-unread', surface, component: 'AbovePrompt', props: BAND })
    expect(ui.find({ text: 'Fix the invoices finished' })).toBeTruthy()

    await ui.press({ key: 'jump' })
    expect(runs).toContainEqual(['open', `claude://claude.ai/epitaxy/${OTHER}`])
    expect(disk[`${MARKERS}/${OTHER}.json`]).toBeUndefined()
  })
}

const type = ($, text: string, inputText: string) =>
  $.prompt.edit({
    origin: { kind: 'composer' },
    text,
    cursor: text.length,
    start: text.length,
    end: text.length,
    inputText,
  })

test('Option+L jumps from any prompt box and leaves the draft alone', async ($, on) => {
  const { runs, clock } = host(on, { files: waiting(2000, 1000, 'question') })
  await start($)

  expect((await type($, 'take ', '¬')).text).toBe('take ')
  await clock.settle()
  expect(runs).toContainEqual(['open', `claude://claude.ai/epitaxy/${OTHER}`])
})

test('Option+L types nothing when no thread is unread', async ($, on) => {
  const { runs, clock } = host(on)
  await start($)

  expect((await type($, 'take ', '¬')).text).toBe('take ')
  await clock.settle()
  expect(runs.some(argv => argv[0] === 'open')).toBe(false)
})

test('a digit as the key jumps from an empty prompt box only', { options: { key: '0' } }, async ($, on) => {
  const { runs, clock } = host(on, { files: waiting(2000, 1000) })
  await start($)

  expect((await type($, 'take ', '0')).text).toBe('take 0')
  expect(runs.some(argv => argv[0] === 'open')).toBe(false)

  expect((await type($, '', '0')).text).toBe('')
  await clock.settle()
  expect(runs).toContainEqual(['open', `claude://claude.ai/epitaxy/${OTHER}`])
})

test('a thread opened since it finished is no longer unread', async ($, on) => {
  const { disk } = host(on, { files: waiting(2000, 3000) })
  await start($)

  const answer = await $.command.run({ command: 'next-unread', args: '' })
  expect(answer.text).toBe('No unread threads.')
  expect(disk[`${MARKERS}/${OTHER}.json`]).toBeUndefined()
})

test('a turn that ends off screen leaves a marker, and the next turn takes it away', async ($, on) => {
  const { disk } = host(on)
  await start($)

  await $.turn.complete({ answer: 'done', durationMs: 10, isAborted: false, turnId: 't1', reason: 'answer' })
  expect(JSON.parse(disk[`${MARKERS}/${SELF}.json`])).toEqual({ at: 5000, kind: 'done' })

  await $.turn.start({ text: 'next', turnId: 't2' })
  expect(disk[`${MARKERS}/${SELF}.json`]).toBeUndefined()
})

test('a permission request off screen leaves a marker, a question keeps its own', async ($, on) => {
  const { disk } = host(on)
  await start($)

  await $.classic.PermissionRequest({ tool_name: 'AskUserQuestion', tool_input: {} })
  expect(disk[`${MARKERS}/${SELF}.json`]).toBeUndefined()

  await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'git push' } })
  expect(JSON.parse(disk[`${MARKERS}/${SELF}.json`])).toEqual({ at: 5000, kind: 'permission' })
})

test('a turn that ends on screen leaves no marker', async ($, on) => {
  const { disk } = host(on, { isOnScreen: true })
  await start($)

  await $.turn.complete({ answer: 'done', durationMs: 10, isAborted: false, turnId: 't1', reason: 'answer' })
  expect(disk[`${MARKERS}/${SELF}.json`]).toBeUndefined()
})

test('a thread a project started leaves no marker and never shows as unread', async ($, on) => {
  const child = JSON.stringify({ title: 'Local session (from a project)', remoteControlSpawn: { projectThreadChild: true } })
  const { disk } = host(on, {
    files: {
      [`${SESSIONS}/${SELF}.json`]: child,
      [`${MARKERS}/${OTHER}.json`]: JSON.stringify({ at: 2000, kind: 'done' }),
      [`${SESSIONS}/${OTHER}.json`]: child,
    },
  })
  await start($)

  await $.turn.complete({ answer: 'done', durationMs: 10, isAborted: false, turnId: 't1', reason: 'answer' })
  expect(disk[`${MARKERS}/${SELF}.json`]).toBeUndefined()

  const answer = await $.command.run({ command: 'next-unread', args: '' })
  expect(answer.text).toBe('No unread threads.')
  expect(disk[`${MARKERS}/${OTHER}.json`]).toBeUndefined()
})

test('a project main thread with an unread reply shows, and the button opens its project', async ($, on) => {
  const { disk, runs, clock, fetches } = host(on, {
    coordinators: [
      coordinator('p1'),
      coordinator('p2', { unread: false }),
      coordinator('p3', { worker_status: 'running' }),
    ],
  })
  await start($)
  await clock.settle()

  expect(fetches[0].init?.auth).toBe('handle')
  expect(fetches[0].init?.headers?.['x-organization-uuid']).toBe('org')
  expect(Object.keys(disk).filter(path => path.includes('/cse_'))).toEqual([`${MARKERS}/cse_p1.json`])

  const ui = await $.ui.mount({ plugin: 'next-unread', surface: 'desktop', component: 'AbovePrompt', props: BAND })
  expect(ui.find({ text: '📅 Planning replied' })).toBeTruthy()

  await ui.press({ key: 'jump' })
  expect(runs).toContainEqual(['open', 'claude://claude.ai/epitaxy/project/chan_p1'])
  expect(disk[`${MARKERS}/cse_p1.json`]).toBeUndefined()
})

test('a project read elsewhere stops showing', async ($, on) => {
  const { disk, clock } = host(on, {
    files: { [`${MARKERS}/cse_p1.json`]: JSON.stringify({ at: 3000, kind: 'reply', title: 'Planning', projectId: 'chan_p1' }) },
    coordinators: [coordinator('p1', { unread: false })],
  })
  await start($)
  await clock.settle()

  expect(disk[`${MARKERS}/cse_p1.json`]).toBeUndefined()
})

test('the cloud is polled once for all open threads', async ($, on) => {
  const { clock, fetches } = host(on, { files: { [`${MARKERS}/projects.polled`]: '4000' } })
  await start($)
  await clock.settle()

  expect(fetches).toEqual([])
})

test('outside the desktop app it does nothing', async ($, on) => {
  const { disk, runs } = host(on, { env: { HOME } })
  await start($)

  await $.turn.complete({ answer: 'done', durationMs: 10, isAborted: false, turnId: 't1', reason: 'answer' })
  expect(Object.keys(disk)).toEqual([])
  expect(runs).toEqual([])
})
