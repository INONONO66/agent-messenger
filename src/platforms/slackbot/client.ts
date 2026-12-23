import { WebClient } from '@slack/web-api'
import { z } from 'zod'

import { collectPayloadText, isPreSendHookConfigured, runPreSendHook, type PreSendEvent } from '@/shared/pre-send-hook'
import { TRANSFER_TIMEOUT_MS } from '@/shared/utils/request-timeout'

import { checkDownloadSize, downloadRequest, type DownloadOptions, readDownload } from '../../shared/download'
import {
  mapSlackListItem,
  type SlackCanvasChange,
  type SlackListCell,
  type SlackListCreateOptions,
  type SlackListFieldInput,
  type SlackListItem,
  type SlackListPage,
} from '../slack-api-types'
import { mapBookmark } from '../slack/client-mappers'
import type { SlackBookmark } from '../slack/types'
import { SlackBotCredentialManager } from './credential-manager'
import { mapSlackFile, mapSlackMessage } from './message-mapper'
import {
  SlackBotError,
  SlackFileSchema,
  type SlackChannel,
  type SlackFile,
  type SlackMessage,
  type SlackUser,
} from './types'

const MAX_RETRIES = 3
const RATE_LIMIT_ERROR_CODE = 'slack_webapi_rate_limited_error'
const USER_ID_PATTERN = /^[UW][A-Z0-9]+$/

export class SlackBotClient {
  private client: WebClient | null = null
  private authTeam: { client: WebClient; teamId: string } | undefined
  private token: string | null = null

  async login(credentials?: { token: string }): Promise<this> {
    if (credentials) {
      this.authTeam = undefined
      const { token } = credentials
      if (!token) {
        throw new SlackBotError('Token is required', 'missing_token')
      }
      if (!token.startsWith('xoxb-')) {
        throw new SlackBotError('Token must be a bot token (xoxb-)', 'invalid_token_type')
      }
      this.token = token
      this.client = new WebClient(token)
    } else {
      const credManager = new SlackBotCredentialManager()
      const creds = await credManager.getCredentials()
      if (!creds) {
        throw new SlackBotError('No credentials configured. Run "auth set <token>" first.', 'not_authenticated')
      }
      await this.login({ token: creds.token })
    }
    return this
  }

  // Authorizes a write and returns the client it was authorized for. Callers send through that client, so a
  // concurrent login() cannot make the hook approve one workspace while the transport writes to another.
  private async authorizeWrite(event: PreSendEvent): Promise<WebClient> {
    const client = this.ensureAuth()
    if (!(await isPreSendHookConfigured())) return client
    const teamId = this.authTeam?.client === client ? this.authTeam.teamId : (await this.testAuth()).team_id
    const target =
      event.target.kind === 'channel'
        ? { ...event.target, id: await this.resolveChannel(event.target.id) }
        : event.target
    this.assertCurrentClient(client)
    await runPreSendHook({ ...event, account: teamId, target })
    this.assertCurrentClient(client)
    return client
  }

  private assertCurrentClient(client: WebClient): void {
    if (this.client !== client) {
      throw new SlackBotError('Authentication changed while authorizing the write. Retry the request.', 'auth_changed')
    }
  }

  private ensureAuth(): WebClient {
    if (!this.client) {
      throw new SlackBotError('Not authenticated. Call .login() first.', 'not_authenticated')
    }
    return this.client
  }

  private async withRetry<T>(operation: () => Promise<T>): Promise<T> {
    let lastError: Error | undefined
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        return await operation()
      } catch (error: any) {
        lastError = error
        if (error.code === RATE_LIMIT_ERROR_CODE && attempt < MAX_RETRIES) {
          const retryAfter = error.retryAfter || 1
          await this.sleep(retryAfter * 1000 * (attempt + 1))
          continue
        }
        break
      }
    }
    const code = (lastError as any)?.code || 'unknown_error'
    const retryAfter = code === RATE_LIMIT_ERROR_CODE ? (lastError as any)?.retryAfter : undefined
    throw new SlackBotError(lastError?.message || 'Unknown error', code, retryAfter)
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }

  private checkResponse(response: { ok?: boolean; error?: string }): void {
    if (!response.ok) {
      throw new SlackBotError(response.error || 'API call failed', response.error || 'api_error')
    }
  }

  async testAuth(): Promise<{
    user_id: string
    team_id: string
    bot_id?: string
    user?: string
    team?: string
  }> {
    const client = this.ensureAuth()
    return this.withRetry(async () => {
      const response = await client.auth.test()
      this.checkResponse(response)
      // Cache the team only for the client that answered, so a stale result cannot survive a re-login.
      if (this.client === client && response.team_id) this.authTeam = { client, teamId: response.team_id }
      return {
        user_id: response.user_id!,
        team_id: response.team_id!,
        bot_id: response.bot_id,
        user: response.user,
        team: response.team,
      }
    })
  }

  async postMessage(
    channel: string,
    text: string,
    options?: {
      thread_ts?: string
      blocks?: unknown[]
      attachments?: unknown[]
      unfurl_links?: boolean
      unfurl_media?: boolean
      mrkdwn?: boolean
    },
  ): Promise<SlackMessage> {
    // Blocks and attachments are published alongside the fallback text, so the policy sees all of it.
    const richContent = {
      ...(options?.blocks === undefined ? {} : { blocks: options.blocks }),
      ...(options?.attachments === undefined ? {} : { attachments: options.attachments }),
    }
    const hasRichContent = Object.keys(richContent).length > 0
    const client = await this.authorizeWrite({
      version: 1,
      platform: 'slackbot',
      action: options?.thread_ts ? 'reply' : 'send',
      // chat.postMessage also accepts a user ID and delivers it as a DM, so report it as a recipient.
      target: { kind: USER_ID_PATTERN.test(channel) ? 'user' : 'channel', id: channel, threadId: options?.thread_ts },
      text: hasRichContent ? [text, ...collectPayloadText(richContent)].filter(Boolean).join('\n') : text,
      ...(hasRichContent ? { richContent } : {}),
    })
    return this.withRetry(async () => {
      const response = await client.chat.postMessage({
        channel,
        text,
        thread_ts: options?.thread_ts,
        blocks: options?.blocks as any,
        attachments: options?.attachments as any,
        unfurl_links: options?.unfurl_links,
        unfurl_media: options?.unfurl_media,
        mrkdwn: options?.mrkdwn,
      })
      this.checkResponse(response)

      const msg = response.message!
      return {
        ts: response.ts!,
        text: msg.text || text,
        type: msg.type || 'message',
        user: msg.user,
        thread_ts: msg.thread_ts,
      }
    })
  }

  async pinMessage(channel: string, ts: string): Promise<void> {
    const client = await this.authorizeWrite({
      version: 1,
      platform: 'slackbot',
      action: 'pin',
      target: { kind: 'channel', id: channel },
    })
    return this.withRetry(async () => {
      const response = await client.pins.add({ channel, timestamp: ts })
      this.checkResponse(response)
    })
  }

  async unpinMessage(channel: string, ts: string): Promise<void> {
    const client = await this.authorizeWrite({
      version: 1,
      platform: 'slackbot',
      action: 'unpin',
      target: { kind: 'channel', id: channel },
    })
    return this.withRetry(async () => {
      const response = await client.pins.remove({ channel, timestamp: ts })
      this.checkResponse(response)
    })
  }

  async scheduleMessage(
    channel: string,
    text: string,
    postAt: number,
    threadTs?: string,
    options?: { readonly blocks?: readonly unknown[] },
  ): Promise<{ readonly scheduledMessageId: string; readonly channelId: string; readonly postAt: number }> {
    const client = await this.authorizeWrite({
      version: 1,
      platform: 'slackbot',
      action: 'schedule',
      target: { kind: 'channel', id: channel, threadId: threadTs },
      text: options?.blocks ? [text, ...collectPayloadText(options.blocks)].filter(Boolean).join('\n') : text,
      ...(options?.blocks ? { richContent: { blocks: options.blocks } } : {}),
    })
    return this.withRetry(async () => {
      const response = await client.chat.scheduleMessage({
        channel,
        text,
        post_at: postAt,
        thread_ts: threadTs,
        ...(options?.blocks ? { blocks: options.blocks as never } : {}),
      })
      this.checkResponse(response)
      return {
        scheduledMessageId: response.scheduled_message_id!,
        channelId: response.channel!,
        postAt: response.post_at!,
      }
    })
  }

  async markRead(channel: string, ts: string): Promise<void> {
    const client = await this.authorizeWrite({
      version: 1,
      platform: 'slackbot',
      action: 'markRead',
      target: { kind: 'channel', id: channel },
    })
    return this.withRetry(async () => {
      const response = await client.conversations.mark({ channel, ts })
      this.checkResponse(response)
    })
  }

  async listListItems(
    listId: string,
    options?: { readonly limit?: number; readonly cursor?: string },
  ): Promise<SlackListPage> {
    return this.withRetry(async () => {
      const response = await this.ensureAuth().apiCall('slackLists.items.list', {
        list_id: listId,
        limit: options?.limit,
        cursor: options?.cursor,
      })
      this.checkResponse(response)
      const items = Array.isArray(response.items) ? response.items.map(mapSlackListItem) : []
      const metadata = response.response_metadata
      const nextCursor =
        metadata && typeof metadata === 'object' && 'next_cursor' in metadata ? metadata.next_cursor : undefined
      return {
        items,
        ...(typeof nextCursor === 'string' && nextCursor !== '' ? { nextCursor } : {}),
      }
    })
  }

  async createListItem(listId: string, initialFields: readonly SlackListFieldInput[]): Promise<SlackListItem> {
    const client = await this.authorizeWrite({
      version: 1,
      platform: 'slackbot',
      action: 'create',
      target: { id: listId },
      text: collectPayloadText(initialFields).join('\n'),
      richContent: { initialFields },
    })
    return this.withRetry(async () => {
      const response = await client.apiCall('slackLists.items.create', {
        list_id: listId,
        initial_fields: initialFields,
      })
      this.checkResponse(response)
      return mapSlackListItem(response.item)
    })
  }

  async updateListItems(listId: string, cells: readonly SlackListCell[]): Promise<void> {
    const client = await this.authorizeWrite({
      version: 1,
      platform: 'slackbot',
      action: 'edit',
      target: { id: listId },
      text: collectPayloadText(cells).join('\n'),
      richContent: { cells },
    })
    return this.withRetry(async () => {
      const response = await client.apiCall('slackLists.items.update', { list_id: listId, cells })
      this.checkResponse(response)
    })
  }

  async deleteListItem(listId: string, itemId: string): Promise<void> {
    const client = await this.authorizeWrite({
      version: 1,
      platform: 'slackbot',
      action: 'delete',
      target: { id: listId },
    })
    return this.withRetry(async () => {
      const response = await client.apiCall('slackLists.items.delete', { list_id: listId, id: itemId })
      this.checkResponse(response)
    })
  }

  async createList(name: string, options: SlackListCreateOptions = {}): Promise<{ readonly listId: string }> {
    const client = await this.authorizeWrite({
      version: 1,
      platform: 'slackbot',
      action: 'create',
      target: { id: name },
      text: [name, ...collectPayloadText(options.descriptionBlocks)].join('\n'),
    })
    return this.withRetry(async () => {
      const response = await client.apiCall('slackLists.create', {
        name,
        description_blocks: options.descriptionBlocks,
        schema: options.schema,
        copy_from_list_id: options.copyFromListId,
        include_copied_list_records: options.includeCopiedListRecords,
        todo_mode: options.todoMode,
      })
      this.checkResponse(response)
      return { listId: String(response.list_id) }
    })
  }

  async createCanvas(
    title: string,
    markdown: string,
    options?: { readonly channelId?: string },
  ): Promise<{ readonly canvasId: string }> {
    const client = await this.authorizeWrite({
      version: 1,
      platform: 'slackbot',
      action: 'create',
      target: options?.channelId ? { kind: 'channel', id: options.channelId } : { id: title },
      text: `${title}\n${markdown}`,
    })
    return this.withRetry(async () => {
      const response = await client.apiCall('canvases.create', {
        title,
        document_content: { type: 'markdown', markdown },
        channel_id: options?.channelId,
      })
      this.checkResponse(response)
      return { canvasId: String(response.canvas_id) }
    })
  }

  async editCanvas(canvasId: string, changes: readonly SlackCanvasChange[]): Promise<void> {
    const client = await this.authorizeWrite({
      version: 1,
      platform: 'slackbot',
      action: 'edit',
      target: { id: canvasId },
      text: collectPayloadText(changes).join('\n'),
      richContent: { changes },
    })
    return this.withRetry(async () => {
      const response = await client.apiCall('canvases.edit', { canvas_id: canvasId, changes })
      this.checkResponse(response)
    })
  }

  async createChannelCanvas(
    channelId: string,
    markdown: string,
    title?: string,
  ): Promise<{ readonly canvasId: string }> {
    const client = await this.authorizeWrite({
      version: 1,
      platform: 'slackbot',
      action: 'create',
      target: { kind: 'channel', id: channelId },
      text: [title, markdown].filter(Boolean).join('\n'),
    })
    return this.withRetry(async () => {
      const response = await client.apiCall('conversations.canvases.create', {
        channel_id: channelId,
        document_content: { type: 'markdown', markdown },
        title,
      })
      this.checkResponse(response)
      return { canvasId: String(response.canvas_id) }
    })
  }

  async getConversationHistory(
    channel: string,
    options?: { limit?: number; cursor?: string },
  ): Promise<SlackMessage[]> {
    return this.withRetry(async () => {
      const response = await this.ensureAuth().conversations.history({
        channel,
        limit: options?.limit || 20,
        cursor: options?.cursor,
      })
      this.checkResponse(response)

      return (response.messages || []).map(mapSlackMessage)
    })
  }

  async getMessage(channel: string, ts: string): Promise<SlackMessage | null> {
    return this.withRetry(async () => {
      const response = await this.ensureAuth().conversations.history({
        channel,
        oldest: ts,
        inclusive: true,
        limit: 1,
      })
      this.checkResponse(response)

      const msg = response.messages?.[0]
      if (!msg || msg.ts !== ts) {
        return null
      }

      return mapSlackMessage(msg)
    })
  }

  async addReaction(channel: string, timestamp: string, emoji: string): Promise<void> {
    // Normalize emoji (remove colons if present)
    const normalizedEmoji = emoji.replace(/^:|:$/g, '')

    const client = await this.authorizeWrite({
      version: 1,
      platform: 'slackbot',
      action: 'react',
      target: { kind: 'channel', id: channel },
    })
    return this.withRetry(async () => {
      const response = await client.reactions.add({
        channel,
        timestamp,
        name: normalizedEmoji,
      })
      this.checkResponse(response)
    })
  }

  async removeReaction(channel: string, timestamp: string, emoji: string): Promise<void> {
    // Normalize emoji (remove colons if present)
    const normalizedEmoji = emoji.replace(/^:|:$/g, '')

    const client = await this.authorizeWrite({
      version: 1,
      platform: 'slackbot',
      action: 'react',
      target: { kind: 'channel', id: channel },
    })
    return this.withRetry(async () => {
      const response = await client.reactions.remove({
        channel,
        timestamp,
        name: normalizedEmoji,
      })
      this.checkResponse(response)
    })
  }

  async addBookmark(channel: string, title: string, link: string): Promise<SlackBookmark> {
    const client = await this.authorizeWrite({
      version: 1,
      platform: 'slackbot',
      action: 'create',
      target: { kind: 'channel', id: channel },
      text: title,
    })
    return this.withRetry(async () => {
      const response = await client.apiCall('bookmarks.add', {
        channel_id: channel,
        title,
        link,
        type: 'link',
      })
      this.checkResponse(response)

      return mapBookmark((response as any).bookmark, { channel_id: channel, title, link, type: 'link' })
    })
  }

  async removeBookmark(channel: string, bookmarkId: string): Promise<void> {
    const client = await this.authorizeWrite({
      version: 1,
      platform: 'slackbot',
      action: 'delete',
      target: { kind: 'channel', id: channel },
    })
    return this.withRetry(async () => {
      const response = await client.apiCall('bookmarks.remove', {
        channel_id: channel,
        bookmark_id: bookmarkId,
      })
      this.checkResponse(response)
    })
  }

  async listBookmarks(channel: string): Promise<SlackBookmark[]> {
    return this.withRetry(async () => {
      const response = await this.ensureAuth().apiCall('bookmarks.list', { channel_id: channel })
      this.checkResponse(response)

      return ((response as any).bookmarks || []).map((bookmark: unknown) =>
        mapBookmark(bookmark, { channel_id: channel, type: 'link' }),
      )
    })
  }

  async listChannels(options?: { limit?: number; cursor?: string }): Promise<SlackChannel[]> {
    const channels: SlackChannel[] = []
    let cursor: string | undefined = options?.cursor

    do {
      // Only wrap individual API call in withRetry, not the entire loop
      const response = await this.withRetry(async () => {
        const res = await this.ensureAuth().conversations.list({
          cursor,
          limit: options?.limit || 200,
          types: 'public_channel,private_channel',
        })
        this.checkResponse(res)
        return res
      })

      if (response.channels) {
        for (const ch of response.channels) {
          channels.push({
            id: ch.id!,
            name: ch.name!,
            is_private: ch.is_private || false,
            is_archived: ch.is_archived || false,
            created: ch.created || 0,
            creator: ch.creator || '',
            topic: ch.topic
              ? {
                  value: ch.topic.value || '',
                  creator: ch.topic.creator || '',
                  last_set: ch.topic.last_set || 0,
                }
              : undefined,
            purpose: ch.purpose
              ? {
                  value: ch.purpose.value || '',
                  creator: ch.purpose.creator || '',
                  last_set: ch.purpose.last_set || 0,
                }
              : undefined,
          })
        }
      }

      cursor = response.response_metadata?.next_cursor
      // Only paginate if no specific limit was requested
      if (options?.limit) break
    } while (cursor)

    return channels
  }

  async getChannelInfo(channel: string): Promise<SlackChannel> {
    return this.withRetry(async () => {
      const response = await this.ensureAuth().conversations.info({ channel })
      this.checkResponse(response)

      const ch = response.channel!
      return {
        id: ch.id!,
        name: ch.name!,
        is_private: ch.is_private || false,
        is_archived: ch.is_archived || false,
        created: ch.created || 0,
        creator: ch.creator || '',
        topic: ch.topic
          ? {
              value: ch.topic.value || '',
              creator: ch.topic.creator || '',
              last_set: ch.topic.last_set || 0,
            }
          : undefined,
        purpose: ch.purpose
          ? {
              value: ch.purpose.value || '',
              creator: ch.purpose.creator || '',
              last_set: ch.purpose.last_set || 0,
            }
          : undefined,
      }
    })
  }

  async resolveChannel(channel: string): Promise<string> {
    const normalized = channel.replace(/^#/, '')

    if (/^[CDG][A-Z0-9]+$/.test(normalized)) {
      return normalized
    }

    const name = normalized
    const channels = await this.listChannels()
    const found = channels.find((ch) => ch.name === name)

    if (!found) {
      throw new SlackBotError(
        `Channel not found: "${channel}". Use channel ID or exact channel name.`,
        'channel_not_found',
      )
    }

    return found.id
  }

  async listUsers(options?: { limit?: number; cursor?: string }): Promise<SlackUser[]> {
    const users: SlackUser[] = []
    let cursor: string | undefined = options?.cursor

    do {
      // Only wrap individual API call in withRetry, not the entire loop
      const response = await this.withRetry(async () => {
        const res = await this.ensureAuth().users.list({
          cursor,
          limit: options?.limit || 200,
        })
        this.checkResponse(res)
        return res
      })

      if (response.members) {
        for (const member of response.members) {
          users.push({
            id: member.id!,
            name: member.name!,
            real_name: member.real_name || member.name || '',
            is_admin: member.is_admin || false,
            is_owner: member.is_owner || false,
            is_bot: member.is_bot || false,
            is_app_user: member.is_app_user || false,
            profile: member.profile
              ? {
                  email: member.profile.email,
                  phone: member.profile.phone,
                  title: member.profile.title,
                  status_text: member.profile.status_text,
                }
              : undefined,
          })
        }
      }

      cursor = response.response_metadata?.next_cursor
      // Only paginate if no specific limit was requested
      if (options?.limit) break
    } while (cursor)

    return users
  }

  async getUserInfo(userId: string): Promise<SlackUser> {
    return this.withRetry(async () => {
      const response = await this.ensureAuth().users.info({ user: userId })
      this.checkResponse(response)

      const member = response.user!
      return {
        id: member.id!,
        name: member.name!,
        real_name: member.real_name || member.name || '',
        is_admin: member.is_admin || false,
        is_owner: member.is_owner || false,
        is_bot: member.is_bot || false,
        is_app_user: member.is_app_user || false,
        profile: member.profile
          ? {
              email: member.profile.email,
              phone: member.profile.phone,
              title: member.profile.title,
              status_text: member.profile.status_text,
            }
          : undefined,
      }
    })
  }

  async updateMessage(channel: string, ts: string, text: string): Promise<SlackMessage> {
    const client = await this.authorizeWrite({
      version: 1,
      platform: 'slackbot',
      action: 'edit',
      target: { kind: 'channel', id: channel },
      text,
    })
    return this.withRetry(async () => {
      const response = await client.chat.update({ channel, ts, text })
      this.checkResponse(response)
      const msg = (response as any).message
      return {
        ts: response.ts!,
        text: msg?.text || response.text || text,
        type: msg?.type || 'message',
        user: msg?.user,
      }
    })
  }

  async getThreadReplies(
    channel: string,
    ts: string,
    options?: { limit?: number; cursor?: string },
  ): Promise<SlackMessage[]> {
    return this.withRetry(async () => {
      const response = await this.ensureAuth().conversations.replies({
        channel,
        ts,
        limit: options?.limit || 100,
        cursor: options?.cursor,
      })
      this.checkResponse(response)

      return (response.messages || []).map(mapSlackMessage)
    })
  }

  async setAssistantStatus(channel: string, threadTs: string, status: string): Promise<void> {
    const client = await this.authorizeWrite({
      version: 1,
      platform: 'slackbot',
      action: 'edit',
      target: { kind: 'channel', id: channel, threadId: threadTs },
      text: status,
    })
    return this.withRetry(async () => {
      const response = await client.assistant.threads.setStatus({
        channel_id: channel,
        thread_ts: threadTs,
        status,
      })
      this.checkResponse(response)
    })
  }

  async joinChannel(channel: string): Promise<void> {
    const client = await this.authorizeWrite({
      version: 1,
      platform: 'slackbot',
      action: 'join',
      target: { kind: 'channel', id: channel },
    })
    return this.withRetry(async () => {
      const response = await client.conversations.join({ channel })
      this.checkResponse(response)
    })
  }

  async deleteMessage(channel: string, ts: string): Promise<void> {
    const client = await this.authorizeWrite({
      version: 1,
      platform: 'slackbot',
      action: 'delete',
      target: { kind: 'channel', id: channel },
    })
    return this.withRetry(async () => {
      const response = await client.chat.delete({ channel, ts })
      this.checkResponse(response)
    })
  }

  async uploadFile(
    channel: string,
    file: Buffer,
    filename: string,
    options?: { thread_ts?: string; title?: string; initial_comment?: string },
  ): Promise<SlackFile> {
    const client = await this.authorizeWrite({
      version: 1,
      platform: 'slackbot',
      action: 'upload',
      target: { kind: 'channel', id: channel, threadId: options?.thread_ts },
      text: options?.initial_comment,
    })
    return this.withRetry(async () => {
      const response = await client.files.uploadV2({
        channel_id: channel,
        file,
        filename,
        thread_ts: options?.thread_ts,
        title: options?.title,
        initial_comment: options?.initial_comment,
      })
      this.checkResponse(response)

      const completionFiles = (response as any).files?.[0]?.files
      const f = completionFiles?.[0]
      if (!f) {
        throw new SlackBotError('No file returned in upload response', 'file_not_found')
      }
      return mapSlackFile(f)
    })
  }

  async listFiles(options?: { channel?: string; user?: string; limit?: number }): Promise<SlackFile[]> {
    return this.withRetry(async () => {
      const response = await this.ensureAuth().files.list({
        channel: options?.channel,
        user: options?.user,
        count: options?.limit,
      })
      this.checkResponse(response)

      return (response.files || []).map((f) => mapSlackFile(f))
    })
  }

  async getFileInfo(fileId: string): Promise<SlackFile> {
    return this.withRetry(async () => {
      const response = await this.ensureAuth().files.info({ file: fileId })
      this.checkResponse(response)

      return mapSlackFile(response.file)
    })
  }

  async downloadFile(fileId: string, options: DownloadOptions = {}): Promise<{ buffer: Buffer; file: SlackFile }> {
    if (!this.token) {
      throw new SlackBotError('Not authenticated. Call .login() first.', 'not_authenticated')
    }
    // A caller's signal owns the download's lifetime; without one the shared transfer limit applies.
    const signal = options.signal ?? AbortSignal.timeout(TRANSFER_TIMEOUT_MS)
    const headers = { Authorization: `Bearer ${this.token}` }
    return downloadRequest(options, async () => {
      // The Web API client's metadata call cannot cancel an in-flight request.
      const metadata = await fetch(`https://slack.com/api/files.info?file=${encodeURIComponent(fileId)}`, {
        headers,
        signal,
      })
      if (!metadata.ok) {
        await metadata.body?.cancel()
        throw new SlackBotError(`Failed to download file metadata: ${metadata.status}`, 'download_failed')
      }
      const parsed = z.object({ ok: z.literal(true), file: SlackFileSchema }).safeParse(await metadata.json())
      if (!parsed.success) throw new SlackBotError('Invalid file metadata response', 'invalid_response')
      const file = parsed.data.file
      checkDownloadSize(file.size, options)
      if (!file.url_private) throw new SlackBotError('File has no download URL', 'no_download_url')
      const response = await fetch(file.url_private, { headers, signal })
      if (!response.ok) {
        await response.body?.cancel()
        throw new SlackBotError(`Failed to download file: ${response.statusText}`, 'download_failed')
      }
      return { buffer: await readDownload(response, options), file }
    })
  }

  async deleteFile(fileId: string): Promise<void> {
    const client = await this.authorizeWrite({
      version: 1,
      platform: 'slackbot',
      action: 'delete',
      target: { id: fileId },
    })
    return this.withRetry(async () => {
      const response = await client.files.delete({ file: fileId })
      this.checkResponse(response)
    })
  }

  async appsConnectionsOpen(appToken: string): Promise<{ url: string }> {
    if (!appToken) {
      throw new SlackBotError('App-level token is required for Socket Mode', 'missing_app_token')
    }
    if (!appToken.startsWith('xapp-')) {
      throw new SlackBotError(
        'Token must be an app-level token (xapp-) with connections:write scope',
        'invalid_app_token_type',
      )
    }

    return this.withRetry(async () => {
      const response = await new WebClient(appToken).apps.connections.open()
      this.checkResponse(response)
      return { url: (response as { url: string }).url }
    })
  }
}
