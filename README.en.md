# Jinn · 镜

[中文](README.md) · [Website](https://jinn.jindequan.top/) · [Download v2.0.1 Beta](https://github.com/Only-AI-Company/Jinn/releases/tag/v2.0.1) · [Architecture (Chinese)](docs/design-spec.md) · [Contribute](CONTRIBUTING.md)

Jinn is a personal desktop AI workspace built on Pi. Turn a conversation into a goal, decide which files and tools the agent can use, then return to review progress, approve actions and inspect results.

For example, ask Jinn to group recurring problems in customer feedback and cite the original notes. Set a weekly check for Monday morning. Open the goal next week to pick up the conversation and compare findings.

![The goals view shows a weekly feedback review, its acceptance criteria and its schedule](docs/images/goals.png)

## Downloads

| Platform | v2.0.1 Beta | Status |
| --- | --- | --- |
| Windows x64 | [EXE installer](https://github.com/Only-AI-Company/Jinn/releases/download/v2.0.1/Jinn-win-x64.exe) | Experimental, unsigned |
| Linux x64 | [AppImage](https://github.com/Only-AI-Company/Jinn/releases/download/v2.0.1/Jinn-linux-x64.AppImage) | Experimental, mark executable before running |
| macOS | [Source archive](https://github.com/Only-AI-Company/Jinn/archive/refs/tags/v2.0.1.zip) | Source only, development requires an Apple signing identity |

Check the download against [SHA256SUMS.txt](https://github.com/Only-AI-Company/Jinn/releases/download/v2.0.1/SHA256SUMS.txt) with `Get-FileHash .\Jinn-win-x64.exe` in PowerShell or `sha256sum Jinn-linux-x64.AppImage` on Linux.

**Use a separate test account and copies of files.** The builds have not been tested for installation and startup on native Windows or Linux systems. Terminal features that depend on the macOS sandbox may be unavailable. Interrupted restores can lose data. Check the folder, attachments and previous receipts before retrying an action.

## First conversation

1. Open Settings → Model services (设置 → 模型服务). Configure your provider, supply credentials if required and enable a model. Provider charges may apply.
2. Start a conversation, select the model and try the prompt below. No mailbox or project folder is needed.
3. Check that the response groups the two export requests together and keeps their original IDs.

> Group the following feedback by problem. For each group, give the original IDs and one improvement. Use only these notes and no tools.
> (1) I cannot find my exported file. (2) Search results lack dates. (3) Let me open the destination folder after export.

Use Goals (目标与节律) to define a recurring task, or Partners (伙伴) to configure other agents. Mail integrations require separate setup. The release contains no embedded Gmail OAuth client credentials.

Jinn stores local data under `.jinn` in your home directory by default. Remote models and services receive the content needed for your requests. Review permissions and avoid unattended external actions during testing. Read the [privacy policy](https://jinn.jindequan.top/privacy.html).

## Run from source

Use Git, Node.js 24 and pnpm 10.11.0. On macOS, you also need the Swift compiler and an Apple Development or Developer ID Application signing identity. Development can use existing Jinn data, so use a separate OS account for testing.

```sh
git clone https://github.com/Only-AI-Company/Jinn.git
cd Jinn
pnpm install --frozen-lockfile
```

Choose the launch command for your system.

- macOS and Linux use `pnpm dev`.
- On Windows, use `pnpm --filter @jinn/desktop dev:raw` to start Electron Vite directly. This avoids a drive-letter import error in the default launcher. The command has not been tested on a Windows machine.

Run `pnpm typecheck` and `pnpm build` to check types and compile the app. See [Contributing](CONTRIBUTING.md) for tests and packaging.

Start with [the Electron and React app](apps/desktop), [host SDK](packages/host-sdk) or [Pi extensions](packages). To maintain a module, [open an issue](https://github.com/Only-AI-Company/Jinn/issues) with your proposed scope and first change. Small pull requests and platform test reports are welcome. [Report security issues privately](SECURITY.md).

## License

Jinn uses the [MIT License](LICENSE) with third-party exceptions. Components adapted from [Rare UI](https://rareui.com) by Swami Malode carry [separate attribution and Commons Clause restrictions](apps/desktop/src/renderer/src/components/ui/RARE-UI-LICENSE.txt). Retain their copyright notices and visible credit link.
