import { createReadStream } from 'node:fs'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { z } from 'zod'

import { type PreSendEvent, runPreSendHook } from '@/shared/pre-send-hook'

import { AccountMessageSchema, botMessageId, parseAccountMessage, sendTopic } from './account-message'
import {
  TelegramAccountError,
  type TelegramAccountClient,
  type TelegramAccountErrorCode,
  type TelegramAccountMessage,
  type TelegramAccountState,
  type TelegramHistoryPage,
  type TelegramLoginAction,
  type TelegramSendContent,
} from './account-types'
import { TdDispatchError, TdReceiver, type TdBinding, type TdEvent, type TdQuery } from './receiver'
import { TdjsonBinding } from './tdlib'
import { TelegramError } from './types'

const Id = z.union([z.number(), z.string()])
const Authorization = z.object({ '@type': z.string() })
const UserFields = z.object({
  type: Authorization,
  first_name: z.string().optional(),
  last_name: z.string().optional(),
})

interface KnownUser {
  readonly isBot: boolean
  readonly name?: string
}

function knownUser(user: z.infer<typeof UserFields>): KnownUser {
  const name = [user.first_name, user.last_name].filter((part) => part !== undefined && part !== '').join(' ')
  return { isBot: user.type['@type'] === 'userTypeBot', ...(name === '' ? {} : { name }) }
}
const File = z.object({
  id: z.number(),
  size: z.number(),
  local: z.object({
    path: z.string(),
    is_downloading_completed: z.boolean(),
    is_downloading_active: z.boolean().optional(),
  }),
})

function failure(event: TdEvent, fallback: TelegramAccountErrorCode, requestRefused = false): TelegramAccountError {
  const message = String(event.error_message ?? event.message ?? 'TDLib request failed')
  const code = /database.*(lock|use)|lock.*database|another instance/i.test(message)
    ? 'session_in_use'
    : /unauthorized|auth_key_unregistered|session.revoked|session_expired/i.test(message)
      ? 'session_lost'
      : /file.*(too[\s_]*(big|large)|size.*limit)/i.test(message)
        ? 'media_too_large'
        : fallback
  return new TelegramAccountError(message, code, requestRefused)
}

function loginAction(state: string): TelegramLoginAction {
  switch (state) {
    case 'authorizationStateWaitPhoneNumber':
      return 'phone'
    case 'authorizationStateWaitCode':
      return 'code'
    case 'authorizationStateWaitPassword':
      return 'password'
    case 'authorizationStateWaitEmailAddress':
      return 'email'
    case 'authorizationStateWaitEmailCode':
      return 'email_code'
    case 'authorizationStateReady':
      return 'ready'
    default:
      throw new TelegramAccountError(`Unsupported authorization state: ${state}`, 'session_lost')
  }
}

const NATIVE_CLOSING = new Set([
  'authorizationStateClosed',
  'authorizationStateClosing',
  'authorizationStateLoggingOut',
])

const SenderUser = z.object({ sender_id: z.object({ '@type': z.literal('messageSenderUser'), user_id: Id }) })
const InputFile = z.object({ '@type': z.literal('inputFileLocal'), path: z.string() })
const Caption = z.object({ '@type': z.literal('formattedText'), text: z.string(), entities: z.array(z.unknown()) })
const InputMessageContent = z.discriminatedUnion('@type', [
  z.object({ '@type': z.literal('inputMessageText'), text: Caption }),
  z.object({ '@type': z.literal('inputMessagePhoto'), photo: InputFile, caption: Caption }),
  z.object({ '@type': z.literal('inputMessageAudio'), audio: InputFile, caption: Caption }),
  z.object({ '@type': z.literal('inputMessageVoiceNote'), voice_note: InputFile, caption: Caption }),
  z.object({ '@type': z.literal('inputMessageVideo'), video: InputFile, caption: Caption }),
  z.object({ '@type': z.literal('inputMessageDocument'), document: InputFile, caption: Caption }),
])

function sendKey(chatId: number | string, messageId: number | string): string {
  return `${chatId}:${messageId}`
}

function stagedFilename(name: string): string {
  const segment = name
    .split(/[\\/]/)
    .at(-1)
    ?.replace(/[^a-zA-Z0-9._-]/g, '_')
  return segment && segment !== '.' && segment !== '..' ? segment : 'upload'
}

function inputContent(
  content: TelegramSendContent,
  stagedPath?: string,
  formatted?: z.infer<typeof Caption>,
): z.infer<typeof InputMessageContent> {
  const caption = formatted ?? {
    '@type': 'formattedText' as const,
    text: content.kind === 'text' ? content.text : (content.caption ?? ''),
    entities: [],
  }
  if (content.kind === 'text') return { '@type': 'inputMessageText', text: caption }
  const file = { '@type': 'inputFileLocal' as const, path: stagedPath ?? ('path' in content ? content.path : '') }
  switch (content.kind) {
    case 'image':
      return { '@type': 'inputMessagePhoto', photo: file, caption }
    case 'audio':
      return { '@type': 'inputMessageAudio', audio: file, caption }
    case 'voice':
      return { '@type': 'inputMessageVoiceNote', voice_note: file, caption }
    case 'video':
      return { '@type': 'inputMessageVideo', video: file, caption }
    case 'file':
      return { '@type': 'inputMessageDocument', document: file, caption }
  }
}

function confirmed(confirmation: TdEvent): { readonly messageId: string; readonly botMessageId?: string } {
  if (confirmation['@type'] === 'updateDeleteMessages')
    throw new TelegramAccountError('Temporary message deleted before confirmation', 'unknown')
  if (confirmation['@type'] === 'updateMessageSendFailed') {
    const error = z.object({ message: z.string(), code: z.number() }).safeParse(confirmation.error)
    throw new TelegramAccountError(error.success ? error.data.message : 'TDLib send failed', 'not_sent')
  }
  return sentMessage(confirmation.message)
}

function sentMessage(value: unknown): { readonly messageId: string; readonly botMessageId?: string } {
  const message = z.object({ id: Id }).safeParse(value)
  if (!message.success) throw new TelegramAccountError('Invalid send confirmation', 'unknown')
  const bot = botMessageId(message.data.id)
  return { messageId: String(message.data.id), ...(bot && { botMessageId: bot }) }
}

class AccountClient implements TelegramAccountClient {
  private binding?: TdBinding
  private receiver?: TdReceiver
  private clientId?: number
  private unsubscribe?: () => void
  private authorization?: string
  private readonly chats = new Map<string, string>()
  private readonly media = new Map<number, TelegramAccountMessage['media'][number]>()
  private readonly handlers = new Set<(message: TelegramAccountMessage) => void>()
  private readonly stateHandlers = new Set<(state: TelegramAccountState) => void>()
  private readonly users = new Map<string, KnownUser>()
  private filesDir?: string
  private ready = false
  private userId?: string
  private lastState?: string
  private closing = false
  private terminal = false
  private nativeClosed = false
  private closeTask?: Promise<void>
  private readonly sent = new Map<string, TdEvent>()
  private readonly sentWaiters = new Map<
    string,
    { resolve: (event: TdEvent) => void; reject: (error: Error) => void }
  >()

  constructor(
    private readonly suppliedBinding?: TdBinding,
    private readonly deadline: (callback: () => void, ms: number) => ReturnType<typeof setTimeout> = setTimeout,
  ) {}

  private async open(): Promise<void> {
    if (this.receiver) return
    try {
      this.binding = this.suppliedBinding ?? (await TdjsonBinding.create())
    } catch (error) {
      if (error instanceof TelegramError && error.code === 'tdlib_not_found') {
        throw new TelegramAccountError(error.message, 'tdlib_not_found')
      }
      throw error
    }
    // close() may end the account while start() awaits its directories or the binding; no native client follows.
    if (this.terminal) throw new TelegramAccountError('Account is closed', 'session_lost')
    this.receiver = TdReceiver.for(this.binding)
    this.clientId = this.binding.createClientId()
    this.unsubscribe = this.receiver.on(this.clientId, (event) => this.onEvent(event))
  }

  private onEvent(event: TdEvent): void {
    switch (event['@type']) {
      case 'updateAuthorizationState':
        return this.onAuthorization(event)
      case 'receiverFailure':
        return this.end('session_lost')
      case 'updateUser':
        return this.onUser(event)
      case 'updateNewChat':
        return this.onChat(event)
      case 'updateNewMessage':
        return this.onNewMessage(event)
      case 'updateMessageSendSucceeded':
      case 'updateMessageSendFailed':
        return this.onSendOutcome(event)
      case 'updateDeleteMessages':
        return this.onDeleted(event)
      default:
        return undefined
    }
  }

  private onAuthorization(event: TdEvent): void {
    const parsed = Authorization.safeParse(event.authorization_state)
    if (!parsed.success) return
    const state = parsed.data['@type']
    this.authorization = state
    if (state === 'authorizationStateClosed') this.nativeClosed = true
    // TDLib announces parameter setup natively before any login step; start() submits the parameters.
    if (state === 'authorizationStateWaitTdlibParameters') return
    if (NATIVE_CLOSING.has(state)) return this.end(this.closing ? 'closed' : 'session_lost')
    if (state !== 'authorizationStateReady') return this.requireLogin(state)
    if (!this.ready) void this.status().catch(() => this.end('session_lost'))
  }

  private requireLogin(state: string): void {
    let action: TelegramLoginAction
    try {
      action = loginAction(state)
    } catch (error) {
      if (error instanceof TelegramAccountError) return this.end('session_lost')
      throw error
    }
    if (action === 'ready') return
    if (this.ready) this.handlers.clear()
    this.ready = false
    this.emitState({ state: 'login_action_required', action })
  }

  private onUser(event: TdEvent): void {
    const user = UserFields.extend({ id: Id }).safeParse(event.user)
    if (user.success && user.data.type['@type'] !== 'userTypeUnknown')
      this.users.set(String(user.data.id), knownUser(user.data))
  }

  private onChat(event: TdEvent): void {
    const chat = z.object({ id: Id, type: Authorization }).safeParse(event.chat)
    if (chat.success) this.chats.set(String(chat.data.id), chat.data.type['@type'])
  }

  private onNewMessage(event: TdEvent): void {
    const message = AccountMessageSchema.safeParse(event.message)
    if (message.success)
      void this.publishMessage(message.data, String(message.data.chat_id)).catch(() => this.end('session_lost'))
  }

  // Temporary message ids are unique only within their chat, so confirmations correlate by chat and id.
  private onSendOutcome(event: TdEvent): void {
    const outcome = z.object({ old_message_id: Id, message: z.object({ chat_id: Id }) }).safeParse(event)
    if (outcome.success) this.settleSend(sendKey(outcome.data.message.chat_id, outcome.data.old_message_id), event)
  }

  private onDeleted(event: TdEvent): void {
    const deleted = z.object({ chat_id: Id, message_ids: z.array(Id) }).safeParse(event)
    if (!deleted.success) return
    for (const id of deleted.data.message_ids) this.settleSend(sendKey(deleted.data.chat_id, id), event)
  }

  private settleSend(key: string, event: TdEvent): void {
    const waiter = this.sentWaiters.get(key)
    if (!waiter) {
      this.sent.set(key, event)
      return
    }
    this.sentWaiters.delete(key)
    waiter.resolve(event)
  }

  private emitState(state: TelegramAccountState): void {
    const key = JSON.stringify(state)
    if (key === this.lastState) return
    this.lastState = key
    for (const handler of this.stateHandlers) handler(state)
  }

  private end(reason: 'session_lost' | 'closed'): void {
    if (this.terminal) return
    this.terminal = true
    this.handlers.clear()
    for (const waiter of this.sentWaiters.values())
      waiter.reject(new TelegramAccountError('Account closed before send confirmation', 'unknown'))
    this.sentWaiters.clear()
    this.emitState({ state: 'closed', reason })
  }

  private async senderUser(id: z.infer<typeof Id> | undefined): Promise<KnownUser | undefined> {
    if (id === undefined) return undefined
    const cached = this.users.get(String(id))
    if (cached !== undefined) return cached
    const user = UserFields.safeParse(await this.call({ '@type': 'getUser', user_id: id }, 'session_lost'))
    if (!user.success) throw new TelegramAccountError('Sender user type unavailable', 'session_lost')
    if (user.data.type['@type'] === 'userTypeUnknown')
      throw new TelegramAccountError('Sender user type unavailable', 'session_lost')
    const known = knownUser(user.data)
    this.users.set(String(id), known)
    return known
  }

  private async publishMessage(raw: z.infer<typeof AccountMessageSchema>, chatId: string): Promise<void> {
    const chatType = await this.chatType(chatId)
    const message = await this.parseMessage(raw, chatType)
    if (message && this.ready && !this.terminal) {
      for (const item of message.media) this.media.set(item.fileId, item)
      for (const handler of this.handlers) handler(message)
    }
  }

  private async parseMessage(
    raw: Parameters<typeof parseAccountMessage>[0],
    chatType: string | undefined,
  ): Promise<TelegramAccountMessage | undefined> {
    const mentions = await this.resolveMentions(raw)
    const user = await this.senderUser(SenderUser.safeParse(raw).data?.sender_id.user_id)
    return parseAccountMessage(raw, chatType, mentions, user?.isBot, user?.name)
  }

  private async resolveMentions(raw: unknown): Promise<ReadonlyMap<string, string>> {
    const result = new Map<string, string>()
    const parsed = z
      .object({
        content: z.object({
          text: z.object({ text: z.string(), entities: z.array(z.unknown()) }).optional(),
          caption: z.object({ text: z.string(), entities: z.array(z.unknown()) }).optional(),
        }),
      })
      .safeParse(raw)
    if (!parsed.success) return result
    const formatted = parsed.data.content.text ?? parsed.data.content.caption
    if (!formatted) return result
    for (const rawEntity of formatted.entities) {
      const entity = z
        .object({
          offset: z.number(),
          length: z.number(),
          type: z.object({ '@type': z.literal('textEntityTypeMention') }),
        })
        .safeParse(rawEntity)
      if (!entity.success) continue
      const username = formatted.text
        .slice(entity.data.offset, entity.data.offset + entity.data.length)
        .replace(/^@/, '')
        .toLowerCase()
      try {
        const chat = await this.call({ '@type': 'searchPublicChat', username }, 'history_unavailable')
        const user = z
          .object({ type: z.object({ '@type': z.literal('chatTypePrivate'), user_id: Id }) })
          .safeParse(chat)
        if (user.success) result.set(username, String(user.data.type.user_id))
      } catch (error) {
        if (!(error instanceof TelegramAccountError)) throw error
      }
    }
    return result
  }

  private async chatType(chatId: string): Promise<string | undefined> {
    if (this.chats.has(chatId)) return this.chats.get(chatId)
    try {
      const chat = await this.call({ '@type': 'getChat', chat_id: chatId }, 'history_unavailable')
      const parsed = z.object({ type: Authorization }).safeParse(chat)
      if (parsed.success) {
        this.chats.set(chatId, parsed.data.type['@type'])
        return parsed.data.type['@type']
      }
    } catch (error) {
      if (!(error instanceof TelegramAccountError)) throw error
    }
    return undefined
  }

  private async call(
    query: TdQuery,
    code: TelegramAccountErrorCode,
    signal?: AbortSignal,
    requestRefused = false,
  ): Promise<TdEvent> {
    if (!this.receiver || this.clientId === undefined)
      throw new TelegramAccountError('Client is not started', 'session_lost')
    try {
      const event = await this.receiver.request(this.clientId, query, 15000, signal)
      if (event['@type'] === 'error')
        throw failure(
          event,
          query['@type'] === 'sendMessage' ? 'not_sent' : code,
          query['@type'] === 'sendMessage' || requestRefused,
        )
      return event
    } catch (error) {
      if (error instanceof TelegramAccountError) throw error
      if (error instanceof TdDispatchError && query['@type'] === 'sendMessage') throw error
      throw new TelegramAccountError(error instanceof Error ? error.message : String(error), code)
    }
  }

  private async authorizeWrite(event: Pick<PreSendEvent, 'action' | 'target' | 'text' | 'files'>): Promise<void> {
    await runPreSendHook({ version: 1, platform: 'telegram', account: this.userId, ...event })
  }

  private waitUpdate(
    predicate: (event: TdEvent) => boolean,
    timeoutMs = 30000,
  ): { promise: Promise<TdEvent>; cancel: (error?: Error) => void } {
    if (!this.receiver || this.clientId === undefined)
      throw new TelegramAccountError('Client is not started', 'session_lost')
    let cancel = (_error?: Error) => {}
    let matched = (_event: TdEvent) => {}
    // Subscribing outside the executor lets a failed receiver throw to the caller instead of an unobserved rejection.
    const stop = this.receiver.on(this.clientId, (event) => {
      if (predicate(event)) matched(event)
    })
    const promise = new Promise<TdEvent>((resolve, reject) => {
      const timer = this.deadline(() => {
        stop()
        reject(new TelegramAccountError('Timed out waiting for TDLib update', 'unknown'))
      }, timeoutMs)
      matched = (event) => {
        clearTimeout(timer)
        stop()
        resolve(event)
      }
      cancel = (error?: Error) => {
        clearTimeout(timer)
        stop()
        if (error) reject(error)
      }
    })
    return { promise, cancel }
  }

  private async status(): Promise<{ readonly state: TelegramLoginAction; readonly userId?: string }> {
    const state = this.authorization
    if (!state) throw new TelegramAccountError('No authorization state', 'session_lost')
    const action = loginAction(state)
    if (action !== 'ready') {
      this.emitState({ state: 'login_action_required', action })
      return { state: action }
    }
    const me = z.object({ id: Id }).parse(await this.call({ '@type': 'getMe' }, 'session_lost'))
    if (this.terminal) throw new TelegramAccountError('Account closed before ready', 'session_lost')
    this.ready = true
    this.userId = String(me.id)
    this.emitState({ state: 'ready', userId: this.userId })
    return { state: 'ready', userId: this.userId }
  }

  async start(input: {
    readonly apiId: number
    readonly apiHash: string
    readonly databaseDir: string
    readonly filesDir: string
  }) {
    if (this.terminal) throw new TelegramAccountError('Account is closed', 'session_lost')
    await mkdir(input.databaseDir, { recursive: true, mode: 0o700 })
    await mkdir(input.filesDir, { recursive: true, mode: 0o700 })
    this.filesDir = input.filesDir
    await this.open()
    const state = await this.call({ '@type': 'getAuthorizationState' }, 'session_lost')
    this.authorization = Authorization.parse(state)['@type']
    if (this.authorization === 'authorizationStateWaitTdlibParameters') {
      const next = this.waitUpdate(
        (event) =>
          event['@type'] === 'updateAuthorizationState' &&
          Authorization.safeParse(event.authorization_state).data?.['@type'] !==
            'authorizationStateWaitTdlibParameters',
      )
      try {
        await this.call(
          {
            '@type': 'setTdlibParameters',
            api_id: input.apiId,
            api_hash: input.apiHash,
            database_directory: input.databaseDir,
            files_directory: input.filesDir,
            use_file_database: true,
            use_chat_info_database: true,
            use_message_database: true,
            use_secret_chats: true,
            database_encryption_key: '',
            system_language_code: 'en',
            device_model: 'agent-messenger',
            system_version: `${process.platform}-${process.arch}`,
            application_version: 'agent-messenger',
          },
          'session_lost',
        )
        this.authorization = Authorization.parse((await next.promise).authorization_state)['@type']
      } finally {
        next.cancel()
      }
    }
    return this.status()
  }

  async authenticate(input: {
    readonly phone?: string
    readonly code?: string
    readonly password?: string
    readonly email?: string
    readonly emailCode?: string
  }) {
    const state = this.authorization
    if (!state) throw new TelegramAccountError('Start the client before authentication', 'session_lost')
    if (state === 'authorizationStateReady') return this.status()
    const query: Record<string, unknown> =
      state === 'authorizationStateWaitPhoneNumber' && input.phone
        ? { '@type': 'setAuthenticationPhoneNumber', phone_number: input.phone, settings: null }
        : state === 'authorizationStateWaitCode' && input.code
          ? { '@type': 'checkAuthenticationCode', code: input.code }
          : state === 'authorizationStateWaitPassword' && input.password
            ? { '@type': 'checkAuthenticationPassword', password: input.password }
            : state === 'authorizationStateWaitEmailAddress' && input.email
              ? { '@type': 'setAuthenticationEmailAddress', email_address: input.email }
              : state === 'authorizationStateWaitEmailCode' && input.emailCode
                ? {
                    '@type': 'checkAuthenticationEmailCode',
                    code: { '@type': 'emailAddressAuthenticationCode', code: input.emailCode },
                  }
                : {}
    if (!query['@type']) throw new TelegramAccountError(`Input required for ${state}`, 'login_action_required')
    const next = this.waitUpdate(
      (event) =>
        event['@type'] === 'updateAuthorizationState' &&
        Authorization.safeParse(event.authorization_state).data?.['@type'] !== state,
    )
    try {
      await this.call(query, 'session_lost')
      this.authorization = Authorization.parse((await next.promise).authorization_state)['@type']
    } finally {
      next.cancel()
    }
    return this.status()
  }

  onMessage(handler: (message: TelegramAccountMessage) => void): () => void {
    this.handlers.add(handler)
    return () => this.handlers.delete(handler)
  }

  onState(handler: (state: TelegramAccountState) => void): () => void {
    this.stateHandlers.add(handler)
    return () => {
      this.stateHandlers.delete(handler)
    }
  }

  async history(
    chatId: string,
    options: { readonly before?: string; readonly limit: number },
  ): Promise<TelegramHistoryPage> {
    if (!this.ready || this.terminal) throw new TelegramAccountError('Account is not ready', 'session_lost')
    const cursor = options.before === undefined ? 0 : Number(options.before) - 1
    if (
      options.before !== undefined &&
      (!Number.isSafeInteger(Number(options.before)) || !Number.isSafeInteger(cursor) || cursor < 1)
    )
      throw new TelegramAccountError('Invalid history cursor', 'history_unavailable')
    const result = await this.call(
      {
        '@type': 'getChatHistory',
        chat_id: chatId,
        from_message_id: cursor,
        offset: 0,
        limit: options.limit,
        only_local: false,
      },
      'history_unavailable',
    )
    const messages = await this.parseMessagePage(chatId, result, 'history_unavailable')
    const oldest = messages.at(-1)
    return { messages, ...(oldest && { before: oldest.messageId }) }
  }

  private async parseMessagePage(
    chatId: string,
    result: TdEvent,
    code: TelegramAccountErrorCode,
  ): Promise<TelegramAccountMessage[]> {
    const page = z.object({ messages: z.array(AccountMessageSchema) }).safeParse(result)
    if (!page.success) throw new TelegramAccountError('Malformed TDLib message page', code)
    const chatType = await this.chatType(chatId)
    const messages: TelegramAccountMessage[] = []
    for (const raw of page.data.messages) {
      const parsed = await this.parseMessage(raw, chatType)
      if (!parsed) throw new TelegramAccountError('Malformed TDLib message page', code)
      messages.push(parsed)
      for (const item of parsed.media) this.media.set(item.fileId, item)
    }
    return messages
  }

  async download(fileId: number, options: { readonly signal: AbortSignal }) {
    if (!this.ready || this.terminal) throw new TelegramAccountError('Account is not ready', 'session_lost')
    if (options.signal.aborted) throw new TelegramAccountError('Download aborted', 'download_failed')
    const completed = this.waitUpdate((event) => {
      if (event['@type'] !== 'updateFile') return false
      const parsed = File.safeParse(event.file)
      return (
        parsed.success &&
        parsed.data.id === fileId &&
        (parsed.data.local.is_downloading_completed || parsed.data.local.is_downloading_active === false)
      )
    })
    const completion = completed.promise.then(
      (event) => ({ event }),
      (error: Error) => ({ error }),
    )
    const abort = () => {
      if (this.binding && this.clientId !== undefined)
        this.binding.send(this.clientId, { '@type': 'cancelDownloadFile', file_id: fileId, only_if_pending: false })
      completed.cancel(new TelegramAccountError('Download aborted', 'download_failed'))
    }
    options.signal.addEventListener('abort', abort, { once: true })
    try {
      const reply = await this.call(
        { '@type': 'downloadFile', file_id: fileId, priority: 1, offset: 0, limit: 0, synchronous: false },
        'download_failed',
        options.signal,
      )
      const first = File.parse(reply)
      const outcome = first.local.is_downloading_completed ? undefined : await completion
      if (outcome && 'error' in outcome) throw outcome.error
      const file = outcome ? File.parse(outcome.event.file) : first
      completed.cancel()
      if (!file.local.is_downloading_completed)
        throw new TelegramAccountError('TDLib download stopped before completion', 'download_failed')
      const expectedSize = this.media.get(fileId)?.size ?? file.size
      if (!file.local.path || file.size !== expectedSize || (await stat(file.local.path)).size !== expectedSize)
        throw new TelegramAccountError('Downloaded file size mismatch', 'download_failed')
      const chunks = async function* () {
        let bytes = 0
        try {
          for await (const chunk of createReadStream(file.local.path, {
            highWaterMark: 64 * 1024,
            signal: options.signal,
          })) {
            bytes += chunk.length
            if (bytes > expectedSize)
              throw new TelegramAccountError('Downloaded file exceeded expected size', 'download_failed')
            yield chunk
          }
          if (bytes !== expectedSize) throw new TelegramAccountError('Downloaded file size mismatch', 'download_failed')
        } catch (error) {
          if (error instanceof TelegramAccountError) throw error
          throw new TelegramAccountError(error instanceof Error ? error.message : String(error), 'download_failed')
        } finally {
          options.signal.removeEventListener('abort', abort)
        }
      }
      const metadata = this.media.get(fileId)
      return { chunks: chunks(), name: metadata?.name ?? '', mime: metadata?.mime ?? '', size: expectedSize }
    } catch (error) {
      completed.cancel()
      options.signal.removeEventListener('abort', abort)
      if (error instanceof TelegramAccountError && error.code === 'download_failed') throw error
      throw new TelegramAccountError(error instanceof Error ? error.message : String(error), 'download_failed')
    }
  }

  async send(
    chatId: string,
    content: TelegramSendContent,
  ): Promise<{ readonly messageId: string; readonly botMessageId?: string }> {
    if (!this.ready || this.terminal) throw new TelegramAccountError('Account is not ready', 'not_sent')
    let topic_id: ReturnType<typeof sendTopic>
    try {
      topic_id = sendTopic(content.threadId)
    } catch {
      throw new TelegramAccountError('Invalid Telegram thread identifier', 'not_sent')
    }
    const bytes = 'bytes' in content ? content.bytes : undefined
    if (bytes && bytes.byteLength > 50 * 1024 * 1024)
      throw new TelegramAccountError('Outbound file exceeds byte limit', 'media_too_large')
    if (bytes && !this.filesDir) throw new TelegramAccountError('Client is not started', 'not_sent')
    await this.authorizeWrite({
      action: content.kind !== 'text' ? 'upload' : content.replyTo ? 'reply' : 'send',
      target: { id: chatId, threadId: content.threadId },
      text: content.kind === 'text' ? content.text : content.caption,
      files: 'path' in content ? [resolve(content.path)] : undefined,
    })
    let stage: string | undefined
    try {
      if (bytes) stage = await mkdtemp(join(this.filesDir ?? '', 'outbound-'))
      const stagedPath = stage && 'name' in content ? join(stage, stagedFilename(content.name)) : undefined
      if (stagedPath && bytes) await writeFile(stagedPath, bytes, { flag: 'wx', mode: 0o600 })
      return await this.sendPrepared(chatId, content, topic_id, stagedPath)
    } catch (error) {
      if (error instanceof TelegramAccountError) throw error
      throw new TelegramAccountError(error instanceof Error ? error.message : String(error), 'not_sent')
    } finally {
      if (stage) await rm(stage, { recursive: true, force: true })
    }
  }

  async markRead(chatId: string, messageIds: readonly string[]): Promise<void> {
    await this.authorizeWrite({ action: 'markRead', target: { id: chatId } })
    await this.call(
      { '@type': 'viewMessages', chat_id: chatId, message_ids: messageIds, source: null, force_read: true },
      'action_failed',
      undefined,
      true,
    )
  }

  async react(chatId: string, messageId: string, emoji: string): Promise<void> {
    await this.authorizeWrite({ action: 'react', target: { id: chatId } })
    await this.call(
      {
        '@type': 'addMessageReaction',
        chat_id: chatId,
        message_id: messageId,
        reaction_type: { '@type': 'reactionTypeEmoji', emoji },
        is_big: false,
        update_recent_reactions: true,
      },
      'action_failed',
      undefined,
      true,
    )
  }

  async unreact(chatId: string, messageId: string, emoji: string): Promise<void> {
    await this.authorizeWrite({ action: 'react', target: { id: chatId } })
    await this.call(
      {
        '@type': 'removeMessageReaction',
        chat_id: chatId,
        message_id: messageId,
        reaction_type: { '@type': 'reactionTypeEmoji', emoji },
      },
      'action_failed',
      undefined,
      true,
    )
  }

  async pin(chatId: string, messageId: string, options?: { readonly silent?: boolean }): Promise<void> {
    await this.authorizeWrite({ action: 'pin', target: { id: chatId } })
    await this.call(
      {
        '@type': 'pinChatMessage',
        chat_id: chatId,
        message_id: messageId,
        disable_notification: options?.silent ?? false,
        only_for_self: false,
      },
      'action_failed',
      undefined,
      true,
    )
  }

  async unpin(chatId: string, messageId: string): Promise<void> {
    await this.authorizeWrite({ action: 'unpin', target: { id: chatId } })
    await this.call(
      { '@type': 'unpinChatMessage', chat_id: chatId, message_id: messageId },
      'action_failed',
      undefined,
      true,
    )
  }

  async edit(chatId: string, messageId: string, text: string, parseMode?: 'html' | 'markdownv2'): Promise<void> {
    await this.authorizeWrite({ action: 'edit', target: { id: chatId }, text })
    const formatted = parseMode
      ? await this.formattedText(text, parseMode)
      : { '@type': 'formattedText' as const, text, entities: [] }
    await this.call(
      {
        '@type': 'editMessageText',
        chat_id: chatId,
        message_id: messageId,
        reply_markup: null,
        input_message_content: {
          '@type': 'inputMessageText',
          text: formatted,
          link_preview_options: null,
          clear_draft: false,
        },
      },
      'action_failed',
      undefined,
      true,
    )
  }

  async remove(chatId: string, messageIds: readonly string[], options?: { readonly revoke?: boolean }): Promise<void> {
    await this.authorizeWrite({ action: 'delete', target: { id: chatId } })
    await this.call(
      { '@type': 'deleteMessages', chat_id: chatId, message_ids: messageIds, revoke: options?.revoke ?? false },
      'action_failed',
      undefined,
      true,
    )
  }

  async setDraft(chatId: string, text: string | undefined): Promise<void> {
    await this.authorizeWrite({ action: 'edit', target: { id: chatId }, text })
    const draft_message =
      text === undefined
        ? null
        : {
            '@type': 'draftMessage',
            reply_to: null,
            date: 0,
            content: {
              '@type': 'draftMessageContentText',
              text: { '@type': 'formattedText', text, entities: [] },
              link_preview_options: null,
            },
            effect_id: 0,
            suggested_post_info: null,
          }
    await this.call(
      { '@type': 'setChatDraftMessage', chat_id: chatId, topic_id: null, draft_message },
      'action_failed',
      undefined,
      true,
    )
  }

  async search(chatId: string, query: string, limit: number): Promise<readonly TelegramAccountMessage[]> {
    if (!this.ready || this.terminal) throw new TelegramAccountError('Account is not ready', 'session_lost')
    const result = await this.call(
      {
        '@type': 'searchChatMessages',
        chat_id: chatId,
        topic_id: null,
        query,
        sender_id: null,
        from_message_id: 0,
        offset: 0,
        limit,
        filter: null,
      },
      'history_unavailable',
    )
    return this.parseMessagePage(chatId, result, 'history_unavailable')
  }

  async markUnread(chatId: string, unread: boolean): Promise<void> {
    await this.authorizeWrite({ action: 'markRead', target: { id: chatId } })
    await this.call(
      { '@type': 'toggleChatIsMarkedAsUnread', chat_id: chatId, is_marked_as_unread: unread },
      'action_failed',
      undefined,
      true,
    )
  }

  async typing(chatId: string, threadId?: string): Promise<void> {
    let topic_id: ReturnType<typeof sendTopic>
    try {
      topic_id = sendTopic(threadId)
    } catch {
      throw new TelegramAccountError('Invalid Telegram thread identifier', 'action_failed', true)
    }
    await this.authorizeWrite({ action: 'typing', target: { id: chatId, threadId } })
    await this.call(
      {
        '@type': 'sendChatAction',
        chat_id: chatId,
        topic_id,
        business_connection_id: '',
        action: { '@type': 'chatActionTyping' },
      },
      'action_failed',
      undefined,
      true,
    )
  }

  private async formattedText(text: string, mode: 'html' | 'markdownv2'): Promise<z.infer<typeof Caption>> {
    const parse_mode =
      mode === 'html' ? { '@type': 'textParseModeHTML' } : { '@type': 'textParseModeMarkdown', version: 2 }
    const parsed = Caption.safeParse(
      await this.call({ '@type': 'parseTextEntities', text, parse_mode }, 'invalid_formatting'),
    )
    if (!parsed.success) throw new TelegramAccountError('TDLib returned no formatted text', 'invalid_formatting')
    return parsed.data
  }

  private async sendPrepared(
    chatId: string,
    content: TelegramSendContent,
    topic_id: ReturnType<typeof sendTopic>,
    stagedPath?: string,
  ): Promise<{ readonly messageId: string; readonly botMessageId?: string }> {
    if (!this.ready || this.terminal) throw new TelegramAccountError('Account is not ready', 'not_sent')
    const reply_to = content.replyTo ? { '@type': 'inputMessageReplyToMessage', message_id: content.replyTo } : null
    const formatted =
      content.kind === 'text' && content.parseMode
        ? await this.formattedText(content.text, content.parseMode)
        : undefined
    const input_message_content = inputContent(content, stagedPath, formatted)
    const options =
      content.kind === 'text' && content.sendAt !== undefined
        ? {
            '@type': 'messageSendOptions',
            scheduling_state: {
              '@type': 'messageSchedulingStateSendAtDate',
              send_date: content.sendAt,
              repeat_period: 0,
            },
          }
        : undefined
    let reply: TdEvent
    try {
      reply = await this.call(
        {
          '@type': 'sendMessage',
          chat_id: chatId,
          reply_to,
          topic_id,
          ...(options === undefined ? {} : { options }),
          input_message_content,
        },
        'unknown',
      )
    } catch (error) {
      if (error instanceof TdDispatchError) throw new TelegramAccountError(error.message, 'not_sent')
      throw error
    }
    const pending = z.object({ id: Id }).safeParse(reply)
    if (!pending.success) throw new TelegramAccountError('Missing temporary send id', 'unknown')
    if (content.kind === 'text' && content.sendAt !== undefined) return sentMessage(reply)
    if (this.terminal) throw new TelegramAccountError('Account closed before send confirmation', 'unknown')
    const key = sendKey(chatId, pending.data.id)
    const confirmation = this.sent.get(key) ?? (await this.awaitConfirmation(key))
    this.sent.delete(key)
    return confirmed(confirmation)
  }

  private awaitConfirmation(key: string): Promise<TdEvent> {
    return new Promise<TdEvent>((resolve, reject) => {
      const timer = this.deadline(() => {
        this.sentWaiters.delete(key)
        reject(new TelegramAccountError('Send confirmation timed out', 'unknown'))
      }, 10000)
      this.sentWaiters.set(key, {
        resolve: (event) => {
          clearTimeout(timer)
          resolve(event)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
    })
  }

  // A failed receiver cannot observe native closure, so the close outcome is unconfirmed.
  private closedUpdate(): ReturnType<AccountClient['waitUpdate']> {
    try {
      return this.waitUpdate(
        (event) =>
          event['@type'] === 'updateAuthorizationState' &&
          Authorization.safeParse(event.authorization_state).data?.['@type'] === 'authorizationStateClosed',
      )
    } catch (error) {
      if (error instanceof TelegramAccountError) throw error
      throw new TelegramAccountError(error instanceof Error ? error.message : String(error), 'unknown')
    }
  }

  // Logical termination does not close the TDLib database; every started client awaits native closure once.
  async close(): Promise<void> {
    if (this.closeTask) return this.closeTask
    if (!this.receiver) {
      this.end('closed')
      return
    }
    this.closeTask = this.shutdown()
    return this.closeTask
  }

  private async shutdown(): Promise<void> {
    if (!this.terminal) this.closing = true
    try {
      await this.closeNative()
    } finally {
      this.end('closed')
      this.unsubscribe?.()
      this.receiver = undefined
    }
  }

  private async closeNative(): Promise<void> {
    if (this.nativeClosed) return
    const closed = this.closedUpdate()
    try {
      if (!this.authorization || !NATIVE_CLOSING.has(this.authorization))
        await this.call({ '@type': 'close' }, 'unknown')
      await closed.promise
    } finally {
      closed.cancel()
    }
  }
}

// The optional binding and deadline are internal fake seams; the package entry exports only the zero-argument factory.
export function createAccountClient(
  binding?: TdBinding,
  deadline?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>,
): TelegramAccountClient {
  return new AccountClient(binding, deadline)
}
