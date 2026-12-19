# 代码签名（SmartScreen）

Windows 自带的 SmartScreen 只信任**受信任 CA 签发的 Authenticode 证书**的签名。未签名的 exe 在被别人下载/运行时会出现：

> Windows 已保护你的电脑 —— Microsoft Defender SmartScreen 阻止了无法识别的应用启动

这份文档说明本项目采用的免费 OSS 签名方案（SignPath Foundation）以及本地签名办法。

## 为什么不用自签名

自签名证书只在本机装过该证书的环境里可信。别人机器上仍会弹同样的警告，所以它**只能用来验证签名流水线通不通**，不能用于分发。

## 方案 A：SignPath Foundation（免费，推荐）

SignPath 给**开源项目**免费提供 OV 代码签名证书，签出来的 exe 在 Windows 上受信任。

### 1. 申请

1. 打开 <https://signpath.org/apply> 填表
2. 关键信息：
   - Repository: `https://github.com/Meiyukichan/madoka`
   - Project path: `dsh-magica-pwa`
   - Build system: GitHub Actions
   - License: 填仓库实际许可证（没有就选 "other" 并说明）
3. 审核通过后会收到一封邮件，包含：
   - Organization ID
   - Project slug
   - Signing policy slug（一般是 `release-signing`）
   - Artifact configuration slug（需要你在 SignPath 后台建一个，指定「签名哪个文件」）

### 2. 配置仓库变量与密钥

在 GitHub 仓库 → Settings → Secrets and variables → Actions：

| 类型 | 名称 | 值 |
|---|---|---|
| Variable | `SIGNPATH_ORGANIZATION_ID` | 邮件里的 organization id |
| Variable | `SIGNPATH_PROJECT_SLUG` | 例如 `dsh-magica-pwa` |
| Variable | `SIGNPATH_SIGNING_POLICY_SLUG` | 例如 `release-signing` |
| Variable | `SIGNPATH_ARTIFACT_CONFIG_SLUG` | 例如 `exe` |
| Secret | `SIGNPATH_API_TOKEN` | SignPath 后台生成的 API token |

变量没配时，`.github/workflows/release-pwa.yml` 的 `sign` 任务会自动跳过，仓库照常构建——所以可以先合并工作流，等审核通过再补变量。

### 3. 建 Artifact Configuration

SignPath 后台 → Project → Artifact configurations → 新建一个，内容大致：

```xml
<artifact-configuration xmlns="http://signpath.io/artifact-configuration/v1">
  <pe-file path="dsh-magica-pwa.exe">
    <authenticode-sign/>
  </pe-file>
</artifact-configuration>
```

### 4. 触发发布

```bash
git tag pwa-v0.1.0
git push origin pwa-v0.1.0
```

工作流会：构建 → 跑测试 → 上传未签名产物 → 提交 SignPath 签名 → 发布带签名 exe 的 Release。

## 方案 B：本地用已有证书签名

拿到证书（PFX 或已装进证书存储）之后：

```powershell
cd dsh-magica-pwa

# PFX file
.\scripts\sign.ps1 -Pfx .\cert.pfx -PfxPassword '你的口令'

# Or the thumbprint from the certificate store
.\scripts\sign.ps1 -Thumbprint 1A2B3C...

# The script finds signtool automatically and adds an SHA256 timestamp (the signature remains valid after the certificate expires)
```

## 方案 C：验证流水线（自签名）

不花钱、也不需要证书，只验证「构建 → 签名 → 验证」这条路是通的：

```powershell
.\scripts\sign.ps1 -SelfSigned
```

预期输出：

```
Successfully signed: ...\target\release\dsh-magica-pwa.exe
签名状态 : UnknownError        ← 自签名不受信，符合预期
时间戳   : CN=DigiCert SHA256 RSA4096 Timestamp Responder ...
```

## 签名前后 exe 的变化（实测）

| 项 | 值 |
|---|---|
| 签名前 | 1052 KB |
| 签名后 | 1060 KB（多出约 8KB 的签名段） |
| 时间戳 | DigiCert RFC3161，证书过期后签名依然有效 |

## 常见问题

**Q：签名了为什么还提示？**
A：三种可能——① 用的是自签名；② 证书不是受信任 CA 签发；③ 系统开了「智能应用控制（SAC）」，它会拦未获得信誉的签名程序。检查 SAC：

```powershell
(Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy').VerifiedAndReputablePolicyState
# 0=disabled  1=enforced  2=evaluation
```

**Q：EV 证书能立刻消除警告吗？**
A：能，但需要硬件 U 盘（HSM），成本高。免费 OSS 的 OV 证书通常也有较好信誉，但极端环境下仍可能需要积累下载量。

**Q：签名会改变 exe 行为吗？**
A：不会，只是附加签名数据段（约 8KB）。
