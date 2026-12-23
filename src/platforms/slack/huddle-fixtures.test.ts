import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'

import { z } from 'zod'

import type { CdpWire } from './huddle-cdp'
import {
  HuddleCommand,
  type HuddleClock,
  type HuddleReply,
  type HuddleRequest,
  type HuddleStart,
} from './huddle-contract'
import { runHuddleHost } from './huddle-host'
import type { HuddleSnapshot } from './huddle-observer'
import type { HuddleProcess, HuddleSpawn } from './huddle-process'
import { HuddleProcesses } from './huddle-process'
import { huddleSelectors } from './huddle-selectors'
import type { HuddleTransport } from './huddle-session'

export function deferred<T>() {
  let resolve = (_value: T) => {}
  let reject = (_error: Error) => {}
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

export class Clock implements HuddleClock {
  readonly pending = new Set<{ ms: number; action: () => void }>()
  readonly scheduled = new Map<number, ReturnType<typeof deferred<void>>>()
  after(ms: number, action: () => void) {
    const entry = { ms, action }
    this.pending.add(entry)
    this.scheduled.get(ms)?.resolve()
    return () => {
      this.pending.delete(entry)
    }
  }
  next(ms: number): Promise<void> {
    if ([...this.pending].some((entry) => entry.ms === ms)) return Promise.resolve()
    const signal = deferred<void>()
    this.scheduled.set(ms, signal)
    return signal.promise
  }
  fire(ms: number) {
    const due = [...this.pending].filter((entry) => entry.ms === ms)
    for (const entry of due) {
      if (entry.ms === ms) {
        this.pending.delete(entry)
        entry.action()
      }
    }
  }
}

export class Child implements HuddleProcess {
  readonly output = new PassThrough()
  readonly errors = new PassThrough()
  readonly receipt = deferred<{ code: number | null; signal: string | null }>()
  readonly exited = this.receipt.promise
  readonly written: Buffer[] = []
  readonly input: Writable
  readonly spawned: Promise<boolean>
  killed = false
  constructor(write?: (chunk: Buffer, done: (error?: Error | null) => void) => void, spawned = true) {
    this.spawned = Promise.resolve(spawned)
    this.input = new Writable({
      highWaterMark: 4,
      write: (chunk: Buffer, _encoding, done) => {
        this.written.push(Buffer.from(chunk))
        if (write) write(chunk, done)
        else done()
      },
    })
  }
  exit(code = 0) {
    this.output.end()
    this.errors.end()
    this.receipt.resolve({ code, signal: null })
  }
  kill() {
    this.killed = true
    this.input.destroy()
    this.output.end()
    this.errors.end()
    this.receipt.resolve({ code: null, signal: 'SIGKILL' })
  }
}

export class Processes {
  readonly calls: { command: string; args: readonly string[]; env?: NodeJS.ProcessEnv; child: Child }[] = []
  readonly opened = new Map<string, ReturnType<typeof deferred<Child>>>()
  readonly failSpawn = new Set<string>()
  failModule = 0
  failUnload = false
  failDefault = false
  unsupportedDefault = false
  missingDefault = false
  failPlayback = false
  mismatch = false
  missingRecord = false
  drainPlayback = true
  moduleCount = 0
  readonly sources = new Map<string, string>()
  defaultSource = 'auto_null.monitor'
  readonly spawn: HuddleSpawn = (command, args, env) => {
    if (command === 'pacat' && this.failPlayback) throw new Error('playback spawn failed')
    const child = new Child(undefined, !this.failSpawn.has(command))
    if (command === 'pacat' && this.drainPlayback) child.input.once('finish', () => child.exit())
    this.calls.push({ command, args, env, child })
    this.opened.get(command === 'pactl' && args[0] === 'subscribe' ? 'pactl-subscribe' : command)?.resolve(child)
    queueMicrotask(() => {
      if (command === 'chromium') {
        child.errors.write('DevTools listening on ws://127.0.0.1:9222/devtools/browser/fixture\n')
      } else if (command === 'pactl' && args[0] !== 'subscribe') this.pactl(args, child)
    })
    return child
  }
  next(command: string): Promise<Child> {
    const signal = deferred<Child>()
    this.opened.set(command, signal)
    return signal.promise
  }
  private pactl(args: readonly string[], child: Child) {
    if (args[0] === 'load-module') {
      this.moduleCount++
      if (this.failModule === this.moduleCount) {
        child.exit(1)
        return
      }
      child.output.write(String(this.moduleCount))
      const name = args.find((arg) => arg.startsWith('source_name='))?.slice('source_name='.length)
      if (name) this.sources.set(String(this.moduleCount), name)
      child.exit()
    } else if (args[0] === 'get-default-source') {
      if (this.unsupportedDefault) {
        child.errors.write('Unknown command: get-default-source\n')
        child.exit(1)
        return
      }
      child.output.write(this.missingDefault ? '\n' : `${this.defaultSource}\n`)
      child.exit()
    } else if (args[0] === '--format=json' && args[1] === 'info') {
      child.output.write(JSON.stringify({ default_source_name: this.missingDefault ? '' : this.defaultSource }))
      child.exit()
    } else if (args[0] === 'set-default-source') {
      if (this.failDefault) {
        child.exit(1)
        return
      }
      this.defaultSource = args[1] ?? this.defaultSource
      child.exit()
    } else if (args[0] === 'unload-module') {
      if (!this.failUnload) {
        const source = this.sources.get(args[1] ?? '')
        if (source === this.defaultSource) this.defaultSource = 'auto_null.monitor'
        this.sources.delete(args[1] ?? '')
      }
      child.exit(this.failUnload ? 1 : 0)
    } else {
      child.output.write(JSON.stringify(this.listing(args[2])))
      child.exit()
    }
  }
  private listing(kind: string | undefined) {
    const chromium = this.calls.find((call) => call.command === 'chromium')
    const app = chromium?.env?.PULSE_PROP_OVERRIDE?.slice('application.name='.length) ?? 'huddle_test'
    if (kind === 'sinks') return [{ index: 20, name: chromium?.env?.PULSE_SINK ?? 'oni_huddle_rx_test' }]
    if (kind === 'sources')
      return [
        { index: 30, name: chromium?.env?.PULSE_SOURCE ?? 'oni_huddle_mic_test' },
        ...[...this.sources.values()].map((name, index) => ({ index: 31 + index, name })),
      ]
    if (kind === 'source-outputs' && this.missingRecord) return []
    return [{ sink: this.mismatch ? 99 : 20, source: 30, properties: { 'application.name': app } }]
  }
}

/** Sessions create and remove profiles here; `start.profile` itself is never created. */
export const fixtureProfileRoot = join(tmpdir(), `agent-messenger-slack-huddle-test-${process.pid}`)
/** Each file that joins through `loopback` removes the shared root once its tests finish. */
export const removeFixtureProfileRoot = () => rm(fixtureProfileRoot, { recursive: true, force: true })
export const request: HuddleRequest = {
  type: 'start',
  mode: 'join',
  workspaceId: 'T1',
  channelId: 'C1',
  speakerId: 'U1',
  seatId: 'U2',
  credentials: { token: 'xoxc-test-secret', cookie: 'cookie-test-secret' },
}
export const start: HuddleStart = { ...request, profile: join(fixtureProfileRoot, 'unit-profile') }
export const snapshot: HuddleSnapshot = {
  url: 'https://app.slack.com/client/T1/C1',
  pageUnavailable: false,
  headerStart: 1,
  preview: 1,
  join: 1,
  previewMuted: false,
  muted: true,
  leave: 0,
  channelActive: 1,
  roomMembers: 1,
  useBoth: 0,
  switchDevice: 0,
  confirmation: 0,
  dialogs: 1,
  peers: ['U1', 'U2'],
}
export const room = {
  type: 'sh_room_join',
  user: 'U2',
  room: { id: 'R1', has_ended: false, participants: ['U1', 'U2'], channels: [] },
  huddle: { channel_id: 'C1' },
  event_ts: '100.000001',
}

const Request = z.object({
  id: z.number(),
  method: z.string(),
  sessionId: z.string().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
})
type Request = z.infer<typeof Request>
export class Wire implements CdpWire {
  readonly opened = Promise.resolve()
  readonly requests: Request[] = []
  state = { ...snapshot }
  main = { ...snapshot, preview: 0, join: 0, dialogs: 0, peers: [], muted: null, previewMuted: null }
  responseStatus = 200
  popupOpened = false
  suppressPopup = false
  inline = false
  serverError = false
  redirect: string | undefined
  subframeStatus = 0
  prePopupConflict = false
  suppressSocket = false
  observationUndefined = false
  answer = true
  auth = { ok: true, team_id: 'T1', user_id: 'U2' }
  room = structuredClone(room)
  hold = new Set<string>()
  /** Holds the page click whose expression names this selector until `release()`. */
  holdClick: string | undefined
  readonly held: Request[] = []
  postJoinConflict = false
  failLeave = false
  closed = false
  receive = (_message: string) => {}
  disconnected = () => {}
  requested = new Map<string, ReturnType<typeof deferred<void>>>()
  subscribe(receive: (message: string) => void, closed: () => void) {
    this.receive = receive
    this.disconnected = closed
    return () => {}
  }
  next(method: string) {
    const signal = deferred<void>()
    this.requested.set(method, signal)
    return signal.promise
  }
  send(message: string) {
    const request = Request.parse(JSON.parse(message))
    this.requests.push(request)
    this.requested.get(request.method)?.resolve()
    if (this.hold.has(request.method) || this.heldClick(request)) {
      this.held.push(request)
      this.requested.get('held')?.resolve()
      return
    }
    queueMicrotask(() => this.respond(request))
  }
  release() {
    this.hold.clear()
    this.holdClick = undefined
    for (const request of this.held.splice(0)) this.respond(request)
  }
  private heldClick(request: Request) {
    const expression = request.params?.expression
    return (
      this.holdClick !== undefined &&
      request.method === 'Runtime.evaluate' &&
      typeof expression === 'string' &&
      expression.includes(JSON.stringify(this.holdClick))
    )
  }
  private respond(request: Request) {
    let result: object = {}
    switch (request.method) {
      case 'Target.createTarget':
        result = { targetId: 'target' }
        break
      case 'Target.attachToTarget':
        result = { sessionId: request.params?.targetId === 'popup-target' ? 'popup' : 'session' }
        break
      case 'Target.setAutoAttach':
        break
      case 'Runtime.runIfWaitingForDebugger':
        this.popupPage()
        break
      case 'Network.setCookie':
        result = { success: true }
        break
      case 'Page.addScriptToEvaluateOnNewDocument':
        result = { identifier: 'script' }
        break
      case 'Page.navigate':
        result = { frameId: 'frame' }
        this.event('Page.frameNavigated', { frame: { id: 'frame', url: request.params?.url } })
        this.event('Network.responseReceived', {
          frameId: 'frame',
          type: 'Document',
          response: { url: request.params?.url, status: this.responseStatus },
        })
        if (this.subframeStatus)
          this.event('Network.responseReceived', {
            frameId: 'subframe',
            type: 'Document',
            response: { url: 'https://app.slack.com/embed', status: this.subframeStatus },
          })
        if (this.redirect) this.event('Page.frameNavigated', { frame: { id: 'frame', url: this.redirect } })
        if (this.serverError) this.main.pageUnavailable = true
        this.mainPage()
        if (!this.suppressSocket)
          this.event('Network.webSocketFrameReceived', {
            response: { opcode: 1, payloadData: '{}' },
          })
        break
      case 'Runtime.evaluate':
        result = this.evaluate(z.string().parse(request.params?.expression), request.sessionId)
        break
      case 'Input.dispatchMouseEvent':
        if (request.params?.type === 'mouseReleased') this.click(request.sessionId)
        break
    }
    this.receive(JSON.stringify({ id: request.id, result }))
  }
  private selected: string | undefined
  private evaluate(expression: string, sessionId?: string): object {
    if (expression.startsWith('fetch(')) return { result: { value: this.auth } }
    if (expression.includes('globalThis.huddleState')) {
      this.popupPage()
      return this.observationUndefined ? { result: { type: 'undefined' } } : { result: { value: null } }
    }
    const leave = expression.includes(JSON.stringify(huddleSelectors.leave))
    if (leave && this.failLeave) {
      this.mainPage()
      return { result: { value: 'selector_missing' } }
    }
    const controls = ['headerStart', 'previewMicrophone', 'join', 'microphone', 'useBoth', 'leave'] as const
    this.selected = controls.find((name) => expression.includes(JSON.stringify(huddleSelectors[name])))
    if (this.selected === 'headerStart' && sessionId !== 'session') throw new Error('header click on popup')
    if (
      this.selected !== 'headerStart' &&
      this.selected !== 'leave' &&
      !(this.inline && sessionId === 'session') &&
      !(this.selected === 'useBoth' && this.prePopupConflict) &&
      sessionId !== 'popup'
    ) {
      throw new Error('popup click on main')
    }
    return { result: { value: { x: 120, y: 80 } } }
  }
  private click(sessionId?: string) {
    if (this.selected === 'headerStart') {
      if (this.suppressPopup) return
      if (this.prePopupConflict) {
        this.main.useBoth = 1
        this.main.switchDevice = 1
        this.mainPage()
        return
      }
      if (this.inline) {
        this.main = { ...this.state }
        this.mainPage()
        return
      }
      this.popupOpened = true
      this.receive(
        JSON.stringify({
          method: 'Target.targetCreated',
          params: { targetInfo: { targetId: 'popup-target', openerId: 'target', type: 'page' } },
        }),
      )
    } else if (this.selected === 'previewMicrophone') {
      this.state.previewMuted = true
      if (this.inline) this.main.previewMuted = true
    } else if (this.selected === 'join') this.join()
    else if (this.selected === 'microphone') {
      this.state.muted = !this.state.muted
      if (this.inline) this.main.muted = this.state.muted
    } else if (this.selected === 'useBoth') {
      if (this.prePopupConflict && sessionId === 'session') {
        this.prePopupConflict = false
        this.main.useBoth = 0
        this.main.switchDevice = 0
      } else {
        this.state.useBoth = 0
        this.state.switchDevice = 0
      }
    } else if (this.selected === 'leave' && sessionId === 'session') this.main.leave = 0
    this.mainPage()
    if (this.popupOpened) this.popupPage()
  }
  private join() {
    this.state = { ...this.state, preview: 0, join: 0, dialogs: 0 }
    if (this.inline) this.main = { ...this.state }
    this.main.leave = 1
    this.main.channelActive = 1
    this.main.roomMembers = 1
    if (!this.answer) {
      this.state.peers = ['U2']
      this.room.room.participants = ['U2']
    }
    if (this.postJoinConflict) {
      this.state.useBoth = 1
      this.state.switchDevice = 1
    }
    this.event(
      'Network.webSocketFrameReceived',
      {
        response: { opcode: 1, payloadData: JSON.stringify(this.room) },
      },
      this.inline ? 'session' : 'popup',
    )
  }
  event(method: string, params: object, sessionId = 'session') {
    this.receive(JSON.stringify({ method, params, sessionId }))
  }
  mainPage() {
    this.event('Runtime.bindingCalled', { name: 'huddleState', payload: JSON.stringify(this.main) })
  }
  popupPage() {
    this.event('Runtime.bindingCalled', { name: 'huddleState', payload: JSON.stringify(this.state) }, 'popup')
  }
  page() {
    if (this.inline) this.mainPage()
    else this.popupPage()
  }
  close() {
    this.closed = true
  }
}

/** A browser process manager whose `close()` kills everything and then rejects. */
export function failingClose(external: Processes, clock: Clock) {
  const processes = new HuddleProcesses(external.spawn, clock)
  processes.close = async () => {
    await HuddleProcesses.prototype.close.call(processes)
    throw new Error('cleanup failed')
  }
  return processes
}

/** Connects the real host to the real session supervisor through typed in-memory IPC. */
export function loopback(profileRoot = fixtureProfileRoot, failClose = false) {
  const external = new Processes()
  const wire = new Wire()
  const clock = new Clock()
  let parentReceive = (_reply: HuddleReply | undefined) => {}
  let parentExit = () => {}
  let childReceive = (_command: HuddleCommand | undefined) => {}
  let childDisconnect = () => {}
  let killed = false
  const host = runHuddleHost(
    {
      send: (message) => queueMicrotask(() => parentReceive(message)),
      subscribe(message, disconnected) {
        childReceive = message
        childDisconnect = disconnected
        return () => {}
      },
      finish: () => queueMicrotask(() => parentExit()),
    },
    {
      audioProcesses: new HuddleProcesses(external.spawn, clock),
      browserProcesses: failClose ? failingClose(external, clock) : new HuddleProcesses(external.spawn, clock),
      connect: () => wire,
      clock,
    },
  )
  const channel: HuddleTransport = {
    send: (message) => queueMicrotask(() => childReceive(HuddleCommand.safeParse(message).data)),
    subscribe(message, exited) {
      parentReceive = message
      parentExit = exited
      return () => {
        parentReceive = () => {}
        parentExit = () => {}
      }
    },
    disconnect: () => childDisconnect(),
    kill: () => {
      killed = true
      for (const call of external.calls) call.child.kill()
    },
  }
  return { transport: () => channel, profileRoot, wire, clock, external, host, killed: () => killed }
}
