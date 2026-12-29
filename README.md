# 镜 · Jinn

[English](README.en.md) · [官网](https://jinn.jindequan.top/) · [下载 v2.0.1 Beta](https://github.com/Only-AI-Company/Jinn/releases/tag/v2.0.1) · [系统设计](docs/design-spec.md) · [参与维护](CONTRIBUTING.md)

Jinn 是基于 Pi 的个人桌面 AI 工作台。你可以把一次对话变成持续跟进的目标，指定可用的资料和工具，再回到同一个地方检查进度、审批操作、查看结果。

比如，每周整理一次用户反馈。你可以让主 Agent 从几份反馈记录中找出重复问题，列出原文依据，再把“每周一复查”设为定时任务。下周打开「目标与节律」，就能从目标回到对应的对话。

![目标与节律页面，展示每周反馈整理的验收标准、操作边界和定时任务](docs/images/goals.png)

## 下载安装

| 平台 | v2.0.1 Beta | 当前限制 |
| --- | --- | --- |
| Windows x64 | [下载 EXE](https://github.com/Only-AI-Company/Jinn/releases/download/v2.0.1/Jinn-win-x64.exe) | 实验版，未签名 |
| Linux x64 | [下载 AppImage](https://github.com/Only-AI-Company/Jinn/releases/download/v2.0.1/Jinn-linux-x64.AppImage) | 实验版，运行前需赋予执行权限 |
| macOS | [下载源码](https://github.com/Only-AI-Company/Jinn/archive/refs/tags/v2.0.1.zip) | 本版无安装包，开发启动需要 Apple 签名身份 |

下载后请对照 [SHA256SUMS.txt](https://github.com/Only-AI-Company/Jinn/releases/download/v2.0.1/SHA256SUMS.txt) 核对文件。Windows 可用 PowerShell 的 `Get-FileHash .\Jinn-win-x64.exe`，Linux 可用 `sha256sum Jinn-linux-x64.AppImage`。

**请先在独立测试环境中使用文件副本。** 两个平台的安装包已构建，尚未实机验证安装与启动。依赖 macOS 沙箱的终端功能可能不可用。恢复中断可能导致数据丢失，继续任务前请核对目录、附件和上次操作的回执。

## 第一次使用

1. 打开「设置 → 模型服务」，配置自己的模型服务，按需填写凭据并启用一个模型。使用付费服务可能产生费用。
2. 新建对话，选择模型，粘贴下面的示例。无需连接邮箱或授权项目目录。
3. 检查回答是否合并了两条导出问题，并保留了反馈编号。

> 请把以下反馈按问题分组，每组列出原始编号和一句改进建议。只用这三条信息，不调用工具。
> ① 导出后找不到文件。② 搜索结果没有日期。③ 希望导出完成后能直接打开所在目录。

想继续尝试，可以在「目标与节律」创建目标，写下验收标准，或在「伙伴」配置其他 Agent 参与任务。邮箱等集成需要单独配置，发布包不含 Gmail OAuth 客户端凭据。

### 数据与权限

默认数据目录是用户主目录下的 `.jinn`。对话、任务和本地文件由应用在本机管理。请求远程模型或使用外部工具时，相关内容会传给对应服务。请检查授权范围，首次测试时避免无人值守外发。详见[隐私说明](https://jinn.jindequan.top/privacy.html)。

## 从源码运行

使用 Git、Node.js 24 和 pnpm 10.11.0。macOS 还需要 Swift 编译器和可用的 Apple Development 或 Developer ID Application 签名身份。开发版可能访问已有的本地数据，建议使用独立的系统用户。

```sh
git clone https://github.com/Only-AI-Company/Jinn.git
cd Jinn
pnpm install --frozen-lockfile
```

安装完成后，按系统选择启动命令。

- macOS 和 Linux 使用 `pnpm dev`。
- Windows 使用 `pnpm --filter @jinn/desktop dev:raw`，直接启动 Electron Vite，避开默认脚本对 Windows 盘符的处理问题。此步骤尚未在 Windows 实机验证。

只想检查代码时，可用 `pnpm typecheck` 和 `pnpm build`。后者编译应用，不生成安装包。[贡献指南](CONTRIBUTING.md) 列出了测试与打包流程。

| 从哪里读代码 | 内容 |
| --- | --- |
| [apps/desktop](apps/desktop) | Electron 主进程、预加载脚本、React 界面和共享类型 |
| [packages/host-sdk](packages/host-sdk) | 扩展与宿主交互的接口 |
| [packages](packages) | 浏览器、记忆、收件箱和文档处理等 Pi 扩展 |
| [docs/design-spec.md](docs/design-spec.md) | 架构、存储、权限与扩展协议 |

## 参与维护

欢迎接手具体模块。可以从复现一个问题、在 Windows 或 Linux 上验证安装，或补充一个扩展示例开始。在 [Issues](https://github.com/Only-AI-Company/Jinn/issues) 说明想维护的范围和第一步计划，或直接提交小型 PR。安全问题请按[安全说明](SECURITY.md)私下报告。

## 许可

项目代码采用 [MIT 许可](LICENSE)，第三方组件遵循各自的许可。部分界面组件改编自 Swami Malode 的 [Rare UI](https://rareui.com)，适用[单独的署名要求和 Commons Clause 限制](apps/desktop/src/renderer/src/components/ui/RARE-UI-LICENSE.txt)。分发时请保留版权声明和可见的署名链接。
