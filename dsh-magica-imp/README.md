# @meiyukichan/dsh-magica-imp

IM 接入插件与**助手宿主**之间的契约：只有类型和常量。

助手宿主的实现在 [`@meiyukichan/dsh-magica-castboard`](../dsh-magica-castboard) 里——
那一个插件同时提供任务看板和助手能力，并通过 `ctx.provide('imp', …)` 把助手能力暴露出来。

## 接入方怎么用

```ts
import type { ImpService } from '@meiyukichan/dsh-magica-imp'
import { IMP_SDK_VERSION } from '@meiyukichan/dsh-magica-imp'

const imp = ctx.get('imp') as ImpService | undefined
if (imp === undefined) return                       // 宿主没装：降级
if (imp.sdkVersion !== IMP_SDK_VERSION) {
  log.warn('契约版本不一致，接口可能有破坏性变更')
}
await imp.templates?.publish(myTemplate)
await imp.messages.send({ appId, trackId, author, text })
```

## 为什么单独成包

- **契约单一来源**：以前每个接入插件手抄一份接口，宿主改了签名也没有编译错误，只能等运行时静默降级；
- **零实现**：这里没有运行时逻辑（只有常量），所以不会被 Node 解析出第二份实例，也就不存在「两份状态」；
- **可版本对齐**：接入方依赖本包的版本号即可表达「我需要哪一代契约」。

## 边界

| 在契约里 | 不在契约里 |
|---|---|
| `apps` / `tracks` / `messages` / `templates` / `interactions` 的能力面 | 各个注册表的**实现类**（`AppRegistry`、`TrackRegistry`…） |
| 上述能力的入参/返回类型与常量 | 装配内部件（`assemble`、`Curator`、投递器） |

需要新的运行时能力时，**在 `ImpService` 上加一个方法**，而不是把实现类暴露出去——
后者会让接入方 `new` 出第二份状态。
