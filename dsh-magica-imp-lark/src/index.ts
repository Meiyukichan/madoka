/**
 * dsh-magica-imp-lark host entry: resolve config, create clients, mount Webhook routes.
 *
 * Currently a P0–P3 skeleton: inbound is wired to imp.send; the outbound deliverer registers on binding.
 * Still to add: template publishing, after-contexts, cards, imp settings-page registration.
 *
 * @module dsh-magica-imp-lark
 */
import { createEventLogger } from '@meiyukichan/dsh-magica-spellbook'
import { join } from 'node:path'

import { resolveConfig, type LarkConfig } from './config.ts'
import { downloadAttachment } from './store/attachments.ts'
import { LarkClient } from './lark/client.ts'
import { GROUP_JOIN_HISTORY_LIMIT, listChatHistory } from './lark/history.ts'
import { analyzeArrival, backfillArrival, markDelayed } from './lark/arrival.ts'
import { IMP_SDK_VERSION } from '@meiyukichan/dsh-magica-imp'

import { LarkOutbound, targetForReply } from './lark/outbound.ts'
import { SessionStore } from './store/sessions.ts'
import { ensureDir } from './store/atomic.ts'
import { LarkService, type ImpFace } from './service.ts'
import { LarkAppsStore } from './store/apps.ts'
import { registerLarkContexts } from './imp/context.ts'
import { questionCard } from './lark/cards.ts'
import type { LarkInteractionEvent } from './imp/interactions.ts'
import { larkTemplateDraft } from './imp/template.ts'
import { startWsTransport } from './lark/ws.ts'
import { LarkRuntime } from './runtime.ts'
import { AppRegistrar } from './lark/register-app.ts'
import { mergeSkills, scanSkills } from './skills.ts'
import { createApiHandler } from './http/api.ts'
import type { ApiProfile, ApiProfileFace } from './http/api.ts'
import { normalizeMessage } from './lark/normalize.ts'

export const name = 'dsh-magica-imp-lark'
export const inject = ['webServer']

export type { LarkConfig }

interface WebServerFace {
  register?(route: { kind: 'prefix'; path: string; handler: (req: unknown, res: unknown) => void }): () => void
}

interface HostFace {
  webServer?: WebServerFace
  get?(name: string): unknown
  on?(name: string, handler: (...args: unknown[]) => void): () => void
  effect?(callback: () => unknown, label?: string): unknown
  provide?(name: string, value: unknown): void
}

export function apply(ctx: unknown, config: LarkConfig = {}): void {
  const resolved = resolveConfig(config)
  const log = createEventLogger('dsh-magica-imp-lark')
  ensureDir(resolved.root)

  if (resolved.appId === undefined || resolved.appSecret === undefined) {
    log.logEvent('warn', 'lark-not-configured', '缺少 appId/appSecret，未启动长连接')
  }

  // Credentials live separately in lark-apps.json with the secret field encrypted; write them through when config supplies them
  const apps = new LarkAppsStore(resolved.root)
  if (resolved.appId !== undefined && resolved.appSecret !== undefined) {
    apps.upsert({ appId: resolved.appId, secret: resolved.appSecret, label: resolved.label, domain: resolved.domain })
  }
  const remembered = resolved.appId === undefined ? apps.list()[0] : apps.get(resolved.appId)
  const appCredentials = {
    appId: resolved.appId ?? remembered?.appId,
    secret: resolved.appSecret ?? (remembered === undefined ? undefined : apps.secretOf(remembered.appId)),
  }

  const client = appCredentials.appId === undefined || appCredentials.secret === undefined
    ? undefined
    : new LarkClient({ baseUrl: resolved.baseUrl, appId: appCredentials.appId, appSecret: appCredentials.secret })
  const outbound = client === undefined ? undefined : new LarkOutbound({ client, baseUrl: resolved.baseUrl })
  const sessions = new SessionStore(resolved.root)
  void sessions.ready()

  const imp = (ctx as HostFace).get?.('imp') as ImpFace | undefined
  if (imp !== undefined) {
    // Version handshake: SDK types guarantee matching signatures at compile time; at runtime confirm the installed implementation is the same generation.
    const version = (imp as { sdkVersion?: unknown }).sdkVersion
    if (version !== IMP_SDK_VERSION) {
      log.logEvent('warn', 'imp-sdk-mismatch',
        `imp.sdkVersion=${String(version)} 期望 ${String(IMP_SDK_VERSION)}：接口可能有破坏性变更`)
    }
    void imp.templates?.publish(larkTemplateDraft()).then(
      () => { log.logEvent('info', 'lark-template-published', 'lark-assistant') },
      (error: unknown) => { log.logEvent('warn', 'lark-template-failed', error instanceof Error ? error.message : String(error)) },
    )
  }
  // One service per Feishu app (credentials, outbound, and attachments are isolated per app).
  const outbounds = new Map<string, LarkOutbound>()
  const outboundFor = (appId: string): LarkOutbound | undefined => {
    const existing = outbounds.get(appId)
    if (existing !== undefined) return existing
    const secret = apps.secretOf(appId)
    if (secret === undefined) return undefined
    const client = new LarkClient({ baseUrl: resolved.baseUrl, appId, appSecret: secret })
    const outbound = new LarkOutbound({ client, baseUrl: resolved.baseUrl })
    outbounds.set(appId, outbound)
    return outbound
  }
  const services = new Map<string, LarkService>()

  /**
   * Backfill history: for each known session, go back from the track's `lastMsgAt` and re-ingest missed user messages.
   * Deduplication uses `messageId` (imp's seen ring + exact id), so overlapping ranges are safe.
   */
  const backfillChats = async (appId: string): Promise<void> => {
    if (resolved.historyBackfill !== true) return
    const secret = apps.secretOf(appId)
    if (secret === undefined) return
    const client = new LarkClient({ baseUrl: resolved.baseUrl, appId, appSecret: secret })
    const service = serviceFor(appId)
    if (service === undefined) return
    for (const session of sessions.list(appId)) {
      if (session.retired === true) continue
      const cursor = imp?.tracks.getTrack(session.impAppId, session.impTrackId)?.lastMsgAt
      let messages: readonly { chatId: string }[] = []
      try {
        messages = await listChatHistory(client, session.chatId, cursor)
      } catch (error) {
        log.logEvent('warn', 'lark-backfill-fetch-failed', `${session.chatId}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      let ingested = 0
      for (const message of messages) {
        const result = await service.ingest(message as never)
        if (result.ok) ingested += 1
      }
      if (messages.length > 0) {
        log.logEvent('info', 'lark-backfilled', `${session.chatId}: fetched=${String(messages.length)} ingested=${String(ingested)} since=${String(cursor ?? 'begin')}`)
      }
    }
  }

  const serviceFor = (appId: string): LarkService | undefined => {
    if (imp === undefined) return undefined
    const existing = services.get(appId)
    if (existing !== undefined) return existing
    const secret = apps.secretOf(appId)
    if (secret === undefined) return undefined
    const appClient = new LarkClient({ baseUrl: resolved.baseUrl, appId, appSecret: secret })
    const appOutbound = outboundFor(appId) ?? new LarkOutbound({ client: appClient, baseUrl: resolved.baseUrl })
    const created = new LarkService({
      appId,
      botName: apps.get(appId)?.label ?? 'DSH 助手',
      templateId: 'lark-assistant',
      label: resolved.label,
      imp,
      sessions,
      outbound: appOutbound,
      impAppIdOf: id => apps.get(id)?.impAppId,
      saveImpAppId: (id, impAppId) => { apps.setImpAppId(id, impAppId) },
      attachments: async input => {
        const saved = await downloadAttachment({ client: appClient, root: resolved.root, ...input })
        return { path: saved.path }
      },
      log: (level, event, detail) => { log.logEvent(level, event, detail) },
      allowlist: () => apps.get(appId)?.allowlist ?? [],
      // An empty allowlist blocks until the user acknowledges it: the default is not "silently open" but "open only after notice and acknowledgment".
      allowlistAcknowledged: () => apps.get(appId)?.allowlistAcknowledged ?? false,
      nameOf: id => apps.get(id)?.label,
      chatName: chatId => appClient.chatName(chatId),
      botInfo: () => appClient.botInfo(),
      userName: openId => appClient.userName(openId),
      chatMembers: chatId => appClient.chatMembers(chatId),
      // Direct messages are sparse, group messages dense: the same period would spam a group, so the two tiers are separate.
      reminder: chatType => ({
        every: chatType === 'p2p' ? resolved.reminderP2pEvery : resolved.reminderGroupEvery,
        ...(resolved.reminderText === undefined ? {} : { text: resolved.reminderText }),
      }),
    })
    services.set(appId, created)
    return created
  }

  const host = ctx as HostFace
  if (imp !== undefined) {
    // Assistant profiles always go through imp (§4.5); the type is defined once by `ImpFace` and not redeclared here.
    const impApps = imp.apps

    /** Create the imp assistant and write its profile into imp (lark keeps only the Feishu credentials). */
    const provisionAssistant = async (created: { appId: string; name?: string; persona?: string; skills?: readonly { name: string; description: string }[] }): Promise<void> => {
      const result = await impApps.create({
        name: created.name ?? '飞书助手',
        templateId: 'lark-assistant',
        // `<assistant bot>` uses the Feishu appId; the owner is filled in from the real sender when binding (see `bindIdentity`).
        account: { bot: created.appId, owner: '' },
        ...(created.persona === undefined || created.persona.trim() === '' ? {} : { persona: created.persona }),
      })
      if (!result.ok) {
        log.logEvent('warn', 'lark-assistant-create-failed', `${created.appId}: ${result.error}`)
        return
      }
      apps.setImpAppId(created.appId, result.app.appId)
      // Platform identity available as soon as the assistant is created (bot open_id / app owner).
      await serviceFor(created.appId)?.syncAssistantIdentity(result.app.appId).catch(() => undefined)
      const skills = created.skills ?? []
      if (skills.length > 0) {
        await impApps.updateProfile?.(result.app.appId, {
          // Descriptions are already available when skills are picked on the settings page, so write them directly; this used to hardcode an empty string, leaving the assistant with a name-only skill list.
          skills: skills.map(skill => ({ name: skill.name, description: skill.description.trim() })),
        })
      }
      log.logEvent('info', 'lark-assistant-created', `${created.appId} → ${result.app.appId}`)
    }

    /** Assistant profile: reads and writes both go through imp (§4.5); lark keeps no copy. */
    const profiles: ApiProfileFace = {
      read: impAppId => impApps.readProfile?.(impAppId),
      update: async (impAppId, patch) => {
        if (impApps.updateProfile === undefined) return { ok: false, error: 'unsupported' }
        const result = await impApps.updateProfile(impAppId, patch)
        return result.ok ? { ok: true } : { ok: false, error: result.error }
      },
    }
    // Assistant plugins use long connections (real-time, no public callback); the runtime supports switch/disconnect/reconnect and closes on unload.
    const runtime = new LarkRuntime({
      resolveSecret: appId => apps.secretOf(appId),
      createTransport: async (appId, secret) => {
        // Built once per connection: the arrival backfill reads history through it.
        const client = new LarkClient({ baseUrl: resolved.baseUrl, appId, appSecret: secret })
        return startWsTransport({
        appId,
        appSecret: secret,
        ...(resolved.wsBaseUrl === resolved.baseUrl ? {} : { domain: resolved.wsBaseUrl }),
        onLog: (level, message) => { log.logEvent(level, 'lark-sdk', message) },
        onMessage: raw => {
          // Dev only: log the **raw event body** pushed by Feishu in one line for field comparison.
          // Only logged when devInject is on, to avoid log spam in production.
          if (resolved.devInject === true) {
            let text: string
            try {
              text = JSON.stringify(raw)
            } catch {
              text = '(unserializable)'
            }
            log.logEvent('info', 'lark-event-raw', text.length > 4000 ? `${text.slice(0, 4000)}…` : text)
          }
          const message = normalizeMessage(raw as never)
          if (message === undefined) return
          const service = serviceFor(appId)
          if (service === undefined) return

          // Feishu long connections are best-effort: late messages must be marked as old, or the assistant will treat them as happening just now.
          const arrivedAt = Date.now()
          const arrival = analyzeArrival(message, { now: () => arrivedAt })
          if (arrival.delayed) {
            log.logEvent('warn', 'lark-message-delayed',
              `${message.chatId} ${message.messageId}: ${String(Math.round(arrival.delayMs / 1000))}s`)
          }
          const accepted = arrival.delayed ? markDelayed(message, arrival, arrivedAt) : message

          void service.ingest(accepted).then(result => {
            const detail = `${message.chatId} ${message.messageId} ok=${String(result.ok)}${result.error === undefined ? '' : ` error=${result.error}`} track=${result.trackId ?? '-'}`
            log.logEvent(result.ok ? 'info' : 'warn', 'message-ingested', detail)
            // Arriving late may mean even earlier messages are missing: backfill once. On-time messages do not trigger it, so zero extra calls.
            // Deduplication is handled by imp per msgId, so overlapping backfills are safe.
            if (arrival.delayed && result.ok) {
              void backfillArrival(client, message.chatId, accepted, () => false, item => service.ingest(item), {
                log: (level, event, text) => { log.logEvent(level, event, text) },
              }).catch(error => {
                log.logEvent('warn', 'lark-arrival-backfill-failed', error instanceof Error ? error.message : String(error))
              })
            }
          })
        },
        onCardAction: async raw => await (serviceFor(appId)?.handleCardAction(raw) ?? undefined),
        // The app-level WS is shared by every chat of this bot: never close it when leaving one
        // group. Only retire that chat's binding and drop its one-off group history.
        onBotDeleted: raw => {
          const chatId = (raw as { chat_id?: unknown } | undefined)?.chat_id
          if (typeof chatId !== 'string' || chatId === '') return
          const service = serviceFor(appId)
          if (service === undefined) return
          void service.handleBotRemoved(chatId).then(() => {
            log.logEvent('info', 'lark-bot-removed', chatId)
          }).catch(error => {
            log.logEvent('warn', 'lark-bot-removed-failed',
              `${chatId}: ${error instanceof Error ? error.message : String(error)}`)
          })
        },
        // The newly added group may already have a conversation: keep the latest messages as a
        // one-off context block for the first new message, without turning them into new prompts.
        onBotAdded: raw => {
          if (resolved.historyBackfill !== true) return
          const chatId = (raw as { chat_id?: unknown } | undefined)?.chat_id
          if (typeof chatId !== 'string' || chatId === '') return
          void (async () => {
            const service = serviceFor(appId)
            if (service === undefined) return
            try {
              const history = await listChatHistory(client, chatId, undefined, {
                descending: true,
                limit: GROUP_JOIN_HISTORY_LIMIT,
              })
              await service.rememberGroupHistory(chatId, history)
              log.logEvent('info', 'lark-group-history-primed', `${chatId}: ${String(history.length)}`)
            } catch (error) {
              log.logEvent('warn', 'lark-group-history-failed',
                `${chatId}: ${error instanceof Error ? error.message : String(error)}`)
            }
          })()
        },
        })
      },
      log: (level, event, detail) => { log.logEvent(level, event, detail) },
    })

    // Create an app via QR scan: Feishu app credentials stay in lark, and the assistant's profile goes to imp (§4.5).
    const registrar = new AppRegistrar({
      onCreated: async created => {
        apps.upsert({
          appId: created.appId,
          secret: created.secret,
          label: created.name ?? '飞书助手',
          domain: resolved.domain,
          // "Open to everyone" was picked in the creation wizard: mark it acknowledged on the spot, so the user need not click the confirmation bar later.
          openToEveryone: created.openToEveryone === true,
        })
        await provisionAssistant(created)
        await runtime.connect(created.appId)
      },
      log: (level, event, detail) => { log.logEvent(level, event, detail) },
    })

    for (const app of apps.list()) {
      void runtime.connect(app.appId).then(async connected => {
        if (!connected) return
        log.logEvent('info', 'lark-ws-ready', app.appId)
        // Write the bot id now; the owner is bound from the first message (union_id).
        if (app.impAppId !== undefined) {
          await serviceFor(app.appId)?.syncAssistantIdentity(app.impAppId).catch(() => undefined)
        }
        // The group name may have been changed by the user in Feishu: recheck channel labels and issue titles on every load.
        await serviceFor(app.appId)?.refreshChannelLabels().then(changed => {
          if (changed > 0) log.logEvent('info', 'lark-labels-refreshed', `${app.appId}: ${String(changed)}`)
        }).catch(error => {
          log.logEvent('warn', 'lark-labels-refresh-failed', error instanceof Error ? error.message : String(error))
        })
        // Feishu drops pushes while the WS is disconnected: backfill missed messages using each track's time cursor.
        await backfillChats(app.appId).catch(error => {
          log.logEvent('warn', 'lark-backfill-failed', error instanceof Error ? error.message : String(error))
        })
      })
    }

    const apiPath = '/lark-api'
    // `webServer.register` returns a bare disposer and does not tie it to our ctx. Dropping
    // it leaves `/lark-api` behind after an unload/reload, and the next register throws
    // `duplicate prefix route`, which fails the fiber.
    const registered = host.webServer?.register?.({
      kind: 'prefix',
      path: apiPath,
      handler: createApiHandler({
        apps,
        sessions,
        runtime,
        registrar,
        profiles,
        devInject: resolved.devInject,
        cardAction: async input => {
          const target = input.appId ?? apps.list()[0]?.appId
          const service = target === undefined ? undefined : serviceFor(target)
          if (service === undefined) return undefined
          return await service.handleCardAction(input.payload)
        },
        inject: async input => {
          const target = input.appId ?? apps.list()[0]?.appId
          const service = target === undefined ? undefined : serviceFor(target)
          if (target === undefined || service === undefined) return { ok: false, error: 'no-app' }
          const result = await service.ingest({
            kind: 'message',
            chatId: input.chatId,
            chatType: input.chatType,
            messageId: input.messageId ?? `dev-${String(Date.now())}`,
            messageType: 'text',
            senderId: input.senderId ?? 'ou_dev',
            ...(input.senderName === undefined ? {} : { senderName: input.senderName }),
            text: input.text,
            attachments: (input.attachments ?? []).map(item => ({
              kind: item.kind,
              key: item.path,
              path: item.path,
              ...(item.name === undefined ? {} : { name: item.name }),
            })),
            mentions: [],
          })
          return {
            ok: result.ok,
            ...(result.error === undefined ? {} : { error: result.error }),
            ...(result.trackId === undefined ? {} : { trackId: result.trackId }),
            ...(result.duplicate === true ? { duplicate: true } : {}),
          }
        },
        log: (level, event, detail) => { log.logEvent(level, event, detail) },
        listSkills: async () => {
          const skills = (ctx as HostFace).get?.('skills') as
            | { list?: (options?: Record<string, unknown>) => Promise<readonly { name: string; description: string }[]> }
            | undefined
          if (skills?.list === undefined) return []
          const workspace = (ctx as HostFace).get?.('workspace') as
            | { current?: () => { directory?: string } | undefined; list?: () => readonly { directory?: string }[] }
            | undefined
          const cwd = workspace?.current?.()?.directory
            ?? workspace?.list?.()[0]?.directory
            ?? process.cwd()
          let list: readonly { name: string; description: string }[] = []
          try {
            list = await skills.list({ cwd })
            if (list.length === 0) list = await skills.list()
          } catch {
            list = []
          }
          const merged = mergeSkills(
            list.map(skill => ({ name: skill.name, description: skill.description, source: 'registry' as const })),
            scanSkills(cwd),
          )
          return merged.map(skill => ({ name: skill.name, description: skill.description }))
        },
        bindAssistant: async (appId, chatId) => {
          const chat = sessions.get({ appId, chatId })
          if (chat === undefined) return { ok: false, error: 'chat-not-found' }
          return { ok: true, trackId: chat.impTrackId }
        },
      }) as never,
    }) as (() => void) | undefined
    if (registered !== undefined) host.effect?.(() => registered, 'dsh-magica-imp-lark: api')
    log.logEvent('info', 'lark-api-ready', apiPath)

    // Outbound: registered only once for the whole plugin (label fixed to lark); use route.trackId to find the concrete chat and owning app.
    const offResponse = imp.messages.onResponse(resolved.label, async (message, route) => {
      const session = route === undefined ? undefined : sessions.byTrack(route.trackId)
      if (session === undefined) {
        // Outbound must explain why delivery failed; callers should not see only delivery-failed.
        log.logEvent('warn', 'lark-response-no-chat', `track=${route?.trackId ?? '-'}`)
        return { ok: false, error: 'no-chat' }
      }
      const outbound = outboundFor(session.appId)
      if (outbound === undefined) {
        log.logEvent('warn', 'lark-response-no-client', `${session.appId}`)
        return { ok: false, error: 'no-client' }
      }
      const target = targetForReply({
        chatId: session.chatId,
        chatType: session.chatType,
        ...(message.at === undefined ? {} : { at: message.at }),
      })
      if (message.text !== '') await outbound.sendText(target, message.text)
      for (const path of message.attachments ?? []) {
        if (/\.(png|jpe?g|gif|webp)$/i.test(path)) await outbound.sendImage(target, path)
        else await outbound.sendFile(target, path)
      }
      return { ok: true, deliveredTo: session.chatId }
    })
    host.effect?.(() => () => { offResponse() }, 'dsh-magica-imp-lark: responses')
    host.effect?.(() => () => {
      runtime.disconnectAll()
      for (const item of services.values()) item.dispose()
    }, 'dsh-magica-imp-lark: runtime')
    const firstAppId = apps.list()[0]?.appId ?? appCredentials.appId
    const primary = firstAppId === undefined ? undefined : serviceFor(firstAppId)
    if (primary !== undefined) host.provide?.('imp-lark', primary)

    // Register in imp's integration list (shown on the settings page)
    const integrations = (imp as unknown as {
      integrations?: {
        register?: (item: unknown) => (() => void) | undefined
      }
    }).integrations
    if (integrations?.register !== undefined && appCredentials.appId !== undefined) {
      const appId = appCredentials.appId
      const dispose = integrations.register({
        id: 'lark',
        label: { zh: '飞书', en: 'Lark' },
        description: { zh: '飞书单聊/群聊助手', en: 'Lark direct and group assistant' },
        capabilities: ['p2p', 'group', 'attachments', 'cards'],
        async status() {
          return { state: 'ready' as const, detail: appId }
        },
        async listAccounts() {
          const chats = sessions.list(appId).length
          return [{ id: appId, label: 'DSH 助手', detail: `${String(chats)} 个对话` }]
        },
      })
      if (dispose !== undefined) {
        host.effect?.(() => () => dispose(), 'dsh-magica-imp-lark: integration')
      }
    }

    // Custom contexts are handed to imp (§6.4): lark only registers data nodes; injection and re-injection after compaction are imp's job.
    const contexts = (imp as unknown as {
      contexts?: Parameters<typeof registerLarkContexts>[0]['contexts']
    }).contexts
    if (contexts !== undefined) {
      const disposeContexts = registerLarkContexts({
        contexts,
        chatOfTrack: trackId => {
          const session = sessions.byTrack(trackId)
          return session === undefined
            ? undefined
            : {
                chatId: session.chatId,
                chatType: session.chatType,
                label: session.label,
                ...(session.userName === undefined ? {} : { userName: session.userName }),
                ...(session.userId === undefined ? {} : { userId: session.userId }),
              }
        },
        label: resolved.label,
        log: (level, event, detail) => { log.logEvent(level, event, detail) },
      })
      host.effect?.(() => () => disposeContexts(), 'dsh-magica-imp-lark: contexts')
    } else {
      log.logEvent('warn', 'lark-contexts-unavailable', 'imp 未提供 contexts 注册表')
    }

    // Interactions (approvals / questions) are also imp-driven: lark only turns events into cards and cards into answers.
    const interactionFace = (imp as unknown as {
      interactions?: { onInteraction(label: string, deliver: (event: LarkInteractionEvent) => Promise<void> | void): () => void }
    }).interactions
    if (interactionFace !== undefined) {
      const offInteraction = interactionFace.onInteraction(resolved.label, async event => {
        if (event.event !== 'requested') return
        const session = event.trackId === undefined ? undefined : sessions.byTrack(event.trackId)
        const outbound = session === undefined ? undefined : outboundFor(session.appId)
        if (session === undefined || outbound === undefined) {
          log.logEvent('warn', 'lark-interaction-unroutable', `${event.interaction.id} track=${event.trackId ?? '-'}`)
          return
        }
        // Assistant sessions are read-only: approvals are always rejected on the imp side, so only question cards are sent here.
        const options = (event.interaction.options ?? []).map(option => ({ label: option.label, value: option.label }))
        const input = {
          interactionId: event.interaction.id,
          title: event.interaction.title,
          question: event.interaction.body,
          options,
          // Without options the card would carry no buttons and no input at all: the user
          // could neither answer nor dismiss it and had to wait out the TTL.
          ...(options.length === 0 ? { allowCustom: true } : {}),
          ...(event.interaction.multiSelect === true ? { multiple: true } : {}),
        }
        // Multi-select submit must map chk_i back to labels from the original question, so remember the question on the service.
        serviceFor(session.appId)?.rememberQuestion(input)
        const card = questionCard(input)
        await outbound.sendCard({ chatId: session.chatId }, card)
        log.logEvent('info', 'lark-interaction-sent', `${event.interaction.id} ${session.chatId}`)
      })
      host.effect?.(() => () => offInteraction(), 'dsh-magica-imp-lark: interactions')
    } else {
      log.logEvent('info', 'lark-interactions-off', 'imp 未启用交互桥（未配置 interactionBaseUrl）')
    }

    host.effect?.(() => () => {
      for (const item of services.values()) item.dispose()
      log.logEvent('info', 'lark-stopped', '插件卸载')
    }, 'dsh-magica-imp-lark: service')
  } else {
    log.logEvent('warn', 'lark-disabled', '缺少 imp 服务或飞书凭据，未挂路由')
  }

  // App records are maintained by `LarkAppsStore` (QR creation, secret, allowlist all live there). Nothing is written here anymore:
  // this used to overwrite the whole record with an "appId only" entry, wiping secret / impAppId / allowlist.
}

/** For tests and debugging: return the storage root. */
export function storageRoot(config: LarkConfig = {}): string {
  return resolveConfig(config).root
}

export { join as _join }
