/**
 * `@meiyukichan/dsh-magica-imp`：IM 接入插件与助手宿主之间的**契约**。
 *
 * 几乎只有类型与少量常量——实现（服务、交互桥、上下文注册）在 `@meiyukichan/dsh-magica-castboard`
 * 里。接入插件这样用：
 *
 * ```ts
 * import type { ImpService } from '@meiyukichan/dsh-magica-imp'
 * const imp = ctx.get('imp') as ImpService | undefined
 * ```
 *
 * 为什么单独成包：契约原来由每个接入插件手抄一份，改了宿主的签名也不会有任何编译错误，
 * 只能等运行时静默降级。类型集中到这里之后，签名一变，所有接入方在编译期就会报错。
 *
 * 为什么几乎纯类型：跨插件只允许 `import type`（0.2 的 purity 规则）；没有运行时代码就不会被
 * Node 解析成第二份模块实例，也就不存在「两份状态」的问题。唯一的运行时导出是
 * `IMP_SDK_VERSION`，供握手判定。
 *
 * @module dsh-magica-castboard/host/imp 契约包（实现在 castboard）
 */

/** SDK 与实现之间的握手版本：接口有破坏性变更时 +1，接入方可据此判断是否兼容。 */
export const IMP_SDK_VERSION = 2

/**
 * 一条频道（单聊 / 群）的提醒节奏。
 *
 * 助手在长对话里会漂移：把复杂的只读查询当普通问题直接答、把读写混合的活留在主会话里干、
 * 用评论而不是 `imp_response` 回应用户。宿主每隔几条用户消息给评论挂一块 `<reminder>` 附注
 * 把规则重述一次。
 *
 * 为什么按频道配而不是全局：单聊消息少、刷新慢，群聊消息密、刷新快——同一个周期在群里会
 * 变成刷屏。频道各配一份，互不影响。
 */
export interface ImpTrackReminder {
  /**
   * 每 N 条用户消息提醒一次；`1` = 每条都提醒，`0` = 这条频道不提醒。
   *
   * 缺省用宿主的默认值（第 1 条 + 之后每 10 条）。
   */
  readonly every?: number
  /**
   * 提醒正文（**不含** `<reminder>` 标签，宿主自己包）。缺省用宿主的内置文案。
   */
  readonly text?: string
}

/** 助手技能：名字 + 一句描述。 */
export interface ImpSkill {
  readonly name: string
  readonly description: string
}

/** 助手设定（设置面板回填、以及创建时的初值）。 */
export interface ImpAppProfile {
  readonly name: string
  readonly persona: string
  readonly skills: readonly ImpSkill[]
}

/** 建助手的入参。 */
export interface ImpCreateAppInput {
  readonly name: string
  readonly templateId: string
  readonly persona?: string
  /** `<assistant bot="…">` 用的平台身份：接入插件传平台侧 id。 */
  readonly account: { readonly bot: string; readonly owner: string }
}

/** 建助手的结果。 */
export type ImpCreateAppResult =
  | { readonly ok: true; readonly app: { readonly appId: string } }
  | { readonly ok: false; readonly error: string }

/** 改设定的补丁：只传要改的字段。 */
export interface ImpUpdateProfilePatch {
  readonly name?: string
  readonly persona?: string
  readonly skills?: readonly ImpSkill[]
}

/** 上下文里的一个数据节点；由 imp 统一转义与截断后写进 XML。 */
export interface ImpXmlNode {
  readonly tag: string
  readonly attrs?: Readonly<Record<string, string>>
  /** 单行正文；与 `lines` / `children` 三选一。 */
  readonly text?: string
  /** 多行正文（每条渲染成一行）；与 `text` / `children` 三选一。 */
  readonly lines?: readonly string[]
  readonly children?: readonly ImpXmlNode[]
}

/** persona 摘要块的条目：`name: description` 一行。 */
export interface ImpChannelSummary {
  /** 一句话：什么时候来看这个库。 */
  readonly hint: string
  /** 库里有什么；单通道 ≤8 条，与其它通道合计 ≤200 字。 */
  readonly entries: readonly { readonly name: string; readonly description: string }[]
}

/** 通道扩展节点的输入：渲染时该通道所属的助手。通道 id 由注册方闭包自知，不在这里重复。 */
export interface ImpChannelContext {
  readonly app: {
    readonly appId: string
    readonly name: string
    /** 助手库目录（写 persona / 技能文件的根）。 */
    readonly libraryDir: string
  }
}

/**
 * 一个自定义蒸馏通道：接入插件用它在助手里声明「自己的库」。
 *
 * 四件事各管一段——`targets` 决定写哪、`summary` 让模型知道库里有啥、
 * `templates` 提供库文件的初始骨架、`renderContext` / `renderProtocol` 追加节点。
 */
export interface ImpDistillChannel {
  /** 小写字母数字与连字符；全局唯一（与内置 persona / skill / memory 也不得重名）。 */
  readonly id: string
  /** 展示名；`zh` 用于 `imp_note` 的通道行。 */
  readonly label: { readonly zh: string; readonly en: string }
  /** 只对这些模板 label 生效；至少一个。 */
  readonly labels: readonly string[]
  /** 写入目标（相对助手库）；至少一个，蒸馏后据此判定「有没有写」。 */
  readonly targets: readonly string[]
  /** 蒸馏指引：只写模板里表达不了的事。 */
  readonly guidance: string
  /** persona 摘要块：让模型知道这个库里有什么。 */
  readonly summary?: ImpChannelSummary
  /** 库文件模板（相对路径 → 内容，≤16 个、单文件 ≤32KB）；加载后落到 `<storages>/imp/scaffold/<id>/`。 */
  readonly templates?: Readonly<Record<string, string>>
  /** 每轮蒸馏上下文的扩展节点，插在 `</templates>` 之后。 */
  readonly renderContext?: (input: ImpChannelContext) => readonly ImpXmlNode[] | undefined
  /** 助手 protocol 的扩展节点，插在 `</relay>` 之后。 */
  readonly renderProtocol?: (input: ImpChannelContext) => readonly ImpXmlNode[] | undefined
  /** `imp_note` 描述里追加的一行。 */
  readonly toolHint?: string
}

/**
 * 助手宿主对外暴露的能力面（`ctx.get('imp')` 的形状）。
 *
 * 只列接入插件真正会用到的东西；内部实现（馆长、注册表、投影等）不在契约里。
 */
export interface ImpService {
  readonly apps: {
    /** 建一个助手（库里落一份 persona/skills + imp-tracks 的根）。 */
    create(input: ImpCreateAppInput): Promise<ImpCreateAppResult>
    /** 全部助手。 */
    list(): readonly ImpAppSummary[]
    /** 按 appId 取一个。 */
    get(appId: string): ImpAppSummary | undefined
    /** 按名字取一个（重名时取第一个）。 */
    byName(name: string): ImpAppSummary | undefined
    /** 助手表变化（新增/删除/改设定）时回调。 */
    onChange(listener: () => void): () => void
    /** 补齐 `<assistant bot>`：早期创建的助手没有这一栏，绑定时补上。 */
    setBot?(appId: string, bot: string): Promise<void>
    /** 绑定主人：`overwrite` 用来纠正旧的共享库账号名。 */
    setOwner?(appId: string, owner: string, options?: { readonly overwrite?: boolean }): Promise<void>
    /** 读助手设定（名字 / 人格 / 技能），设置面板回填用。 */
    readProfile?(appId: string): ImpAppProfile | undefined
    /** 改助手设定。 */
    updateProfile?(appId: string, patch: ImpUpdateProfilePatch): Promise<{ readonly ok: boolean; readonly error?: string }>
    /** 按当前的设定文件重新落盘（改完磁盘上的 persona/skills 后调用）。 */
    reinitialize?(appId: string): readonly string[]
  }

  readonly tracks: {
    /** 一个 IM 频道（单聊 / 群）建一条 track，绑定到一个 issue。 */
    createTrack(appId: string, input: { readonly label?: string }): { readonly trackId: string }
    /** 读频道游标（`lastMsgAt`），补历史时当起点。 */
    getTrack(appId: string, trackId: string): ImpTrackView | undefined
    /** 一个助手的全部频道。 */
    tracksOf(appId: string): readonly ImpTrackView[]
    /** issue 反查频道（含所属助手）。 */
    trackOfIssue(issueId: string): { readonly appId: string; readonly track: ImpTrackView } | undefined
    /** 当前所有助手 issue（含历史）。 */
    allIssueIds(): readonly string[]
    /** 这条消息是否已经处理过（去重游标）。 */
    hasSeen(appId: string, trackId: string, msgId: string, at?: number): boolean
    /** 记下一条已处理的消息。 */
    markSeen(appId: string, trackId: string, msgId: string, at?: number): boolean
    /** 一轮结束：更新频道的活跃时间。 */
    touchTurn(appId: string, trackId: string): void
    /** 只改频道标签（不动 issue）。 */
    relabel(appId: string, trackId: string, label: string): void
    /** 用 `助手名 - 频道标签` 重写 issue 标题。 */
    retitle(appId: string, trackId: string): Promise<{ readonly ok: boolean; readonly error?: string }>
    /**
     * 设定一条频道的提醒节奏与文案；传 `undefined` 恢复宿主默认。
     *
     * 可选方法：更早的宿主没有它，调用方用 `?.` 判断即可（0.2 里按频道配置提醒是新增能力）。
     */
    setReminder?(appId: string, trackId: string, reminder: ImpTrackReminder | undefined): void
    /** 读一条频道的提醒设置；从没设过时返回 `undefined`（表示用默认值）。 */
    reminderOf?(appId: string, trackId: string): ImpTrackReminder | undefined
    /** 删掉一个助手的全部频道（删助手时用）。 */
    removeApp(appId: string): void
  }

  readonly messages: {
    /** 入向消息：去重、落评论、唤起会话。 */
    send(input: ImpSendInput): Promise<ImpSendResult>
    /** 订阅出向：会话里用 `imp_response` 发出的内容会送回这里。 */
    onResponse(label: string, deliver: ImpResponseDeliver): () => void
    /** 登记附件下载器：入向附件只给 `url` 时由它落盘。 */
    onDownload?(label: string, download: (input: ImpDownloadInput) => Promise<{ readonly path: string }>): () => void
    /** 声明本平台的附件能力（图片/文件/链接）。 */
    setCapabilities?(label: string, capabilities: ImpPlatformCapabilities): () => void
    /** 读本平台的附件能力。 */
    capabilitiesOf?(label: string): ImpPlatformCapabilities
  }

  /** 待决交互（提问 / 审批）；宿主没接交互面时缺省。 */
  readonly interactions?: ImpInteractionFace

  /** 助手模板：接入插件启动时注册自己的模板（一个平台一个 label）。 */
  readonly templates?: {
    publish(draft: ImpTemplateDraft): Promise<ImpPublishTemplateResult>
    list(): readonly ImpTemplate[]
    get(templateId: string): ImpTemplate | undefined
    /** 校验一份草稿，返回问题清单（空数组 = 可以发布）。 */
    validate(draft: ImpTemplateDraft): readonly { readonly field: string; readonly code: string }[]
  }

  /**
   * 自定义蒸馏通道：接入插件声明「自己的库」。
   *
   * 注册失败会抛错（id 重复、`targets` 为空、`summary` / `templates` 超限、路径不安全），
   * 让插件在启动时而不是首次蒸馏时发现问题。
   */
  readonly distillChannels?: {
    /** 注册一个通道；返回注销函数（进 `ctx.effect`）。 */
    register(channel: ImpDistillChannel): () => void
    /** 已注册的自定义通道（不含内置 persona / skill / memory）。 */
    list(): readonly ImpDistillChannel[]
  }
}

/** 助手概要（列表与查询用）。 */
export interface ImpAppSummary {
  readonly appId: string
  readonly name: string
  readonly templateId: string
  /** 助手库目录（写 persona / 技能文件的根）。 */
  readonly libraryDir: string
}

/** 频道概要。 */
export interface ImpTrackView {
  readonly trackId: string
  readonly label: string
  readonly issueId?: string
  readonly lastMsgAt?: number
}

/** 附件下载入参（入向附件只带 `url` 时用）。 */
export interface ImpDownloadInput {
  readonly kind: ImpAttachmentKind
  readonly url?: string
  readonly name?: string
}

/** 平台附件能力。 */
export interface ImpPlatformCapabilities {
  readonly group?: boolean
  readonly image?: boolean
  readonly file?: boolean
  readonly link?: boolean
}

/**
 * 模板草稿：不含 imp 维护的 version / rev / 时间戳。
 *
 * 接入插件发布自己的模板，`label` 决定出向消息按哪个频道投递。
 */
export interface ImpTemplateDraft {
  readonly templateId: string
  readonly label: string
  readonly name: { readonly zh: string; readonly en?: string }
  readonly description: string
  readonly plugin: string
  readonly persona?: string
  readonly channels?: Readonly<Record<string, { readonly templates: Readonly<Record<string, string>> }>>
}

/** 模板落盘形态：草稿 + 格式版本 + 修订号 + 时间戳。 */
export interface ImpTemplate extends ImpTemplateDraft {
  readonly version: number
  readonly rev: number
  readonly createdAt: number
  readonly updatedAt: number
}

export type ImpPublishTemplateResult =
  | { readonly ok: true; readonly template: ImpTemplate; readonly created: boolean; readonly unchanged: boolean }
  | { readonly ok: false; readonly error: 'template-id-taken'; readonly owner: string }
  | { readonly ok: false; readonly error: 'label-taken'; readonly owner: string }
  | { readonly ok: false; readonly error: 'invalid'; readonly problems: readonly { readonly field: string; readonly code: string }[] }

/** 附件种类。 */
export type ImpAttachmentKind = 'image' | 'file' | 'link'

/**
 * 入向附件：平台侧原样交给 imp。
 *
 * `path` 是「频道已经下载好」的快路径；只给 `url`/`kind` 时由接入插件负责下载。
 */
export interface ImpRemoteAttachment {
  readonly kind: ImpAttachmentKind
  readonly name?: string
  readonly url?: string
  /** 频道已经下载好时直接给绝对路径。 */
  readonly path?: string
  readonly size?: number
  readonly mime?: string
}

/** Structured context annotation owned by the integration plugin; rendered next to the comment. */
export interface ImpInboundAnnotation {
  readonly tag: string
  readonly text: string
}

/** 一条入向消息。 */
export interface ImpSendInput {
  readonly appId: string
  readonly trackId: string
  readonly author: { readonly account: string; readonly displayName?: string }
  readonly text?: string
  readonly attachments?: readonly ImpRemoteAttachment[]
  readonly msgId?: string
  /** 平台时间戳（毫秒）：去重游标与历史回填都用它。 */
  readonly at?: number
  /**
   * Optional annotations to attach to the comment written for this message, e.g. a platform adapter's
   * one-off chat-history context. The host renders them as XML siblings of the comment.
   */
  readonly annotations?: readonly ImpInboundAnnotation[]
}

export interface ImpSendResult {
  readonly ok: boolean
  readonly duplicate?: boolean
  readonly warnings?: readonly string[]
  readonly error?: string
}

/** 出向投递：把会话的回复送到平台。 */
export type ImpResponseDeliver = (
  message: {
    readonly text: string
    readonly attachments?: readonly string[]
    /** 群聊里要 @ 的目标（open_id 或 `all`）；平台适配器按自己的协议转成 mention。 */
    readonly at?: string
  },
  route?: { readonly label: string; readonly appId: string; readonly trackId: string },
) => Promise<{ readonly ok: boolean; readonly deliveredTo?: string; readonly error?: string }>
  | { readonly ok: boolean; readonly deliveredTo?: string; readonly error?: string }

/** 交互应答面：接入插件把用户在平台上的选择送回去。 */
export interface ImpInteractionFace {
  answer(input: {
    readonly interactionId: string
    readonly approved?: boolean
    readonly answer?: string
    readonly selected?: readonly string[]
  }): Promise<'answered' | 'not-found' | 'invalid'>
  cancel(interactionId: string): Promise<'cancelled' | 'not-found'>
}

/** 交互事件：接入插件据此推卡片。 */
export interface ImpInteractionEvent {
  readonly event: 'requested' | 'closed'
  readonly sessionId?: string
  readonly appId?: string
  readonly trackId?: string
  readonly label?: string
  readonly interaction: {
    readonly id: string
    readonly kind: 'approval' | 'question'
    readonly title: string
    readonly body: string
    readonly options?: readonly { readonly label: string; readonly description?: string }[]
    readonly multiSelect?: boolean
    readonly createdAt: number
  }
  readonly outcome?: 'answered' | 'rejected' | 'cancelled' | 'expired'
}

/** 订阅交互事件。 */
export type ImpInteractionDeliver = (event: ImpInteractionEvent) => Promise<void> | void
