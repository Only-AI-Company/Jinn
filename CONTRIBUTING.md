# Contributing to Jinn · 参与维护

欢迎用中文或英文提交问题与 PR。想长期维护某个模块，可以先在 [Issues](https://github.com/Only-AI-Company/Jinn/issues) 说明范围、复现步骤和准备做的第一项改动。安全问题请[私下报告](SECURITY.md)。

Issues and pull requests are welcome in English or Chinese. To take on a module, describe the area, a reproducible problem and the first change you want to make in an issue. Good starting points include Windows and Linux installation reports, focused regression tests and extension examples.

## Local checks · 本地验证

Follow the [source setup](README.en.md) or [中文安装步骤](README.md). Run these from the repository root in a test account with a graphical desktop. The full suite includes macOS-specific tests and a time assertion that expects UTC+8. The commands below use a POSIX shell.

```sh
export TZ=Asia/Shanghai
pnpm --filter @jinn/desktop exec vitest run tests/gmail-builtin-client.test.ts
pnpm verify
pnpm test:smoke
```

Replace the first test path with one relevant to your change. `pnpm verify` runs type checking, compilation and unit tests. For interface changes, also run `pnpm test:app` and describe what you verified in Electron. Report skipped checks and platform limitations.

## Pull requests · 提交改动

- Fork the repository, branch from `main` and keep each PR focused on one behavior. Include reproduction steps, expected results and test evidence.
- Keep extension code on the [host SDK](packages/host-sdk) boundary. Update the [design](docs/design-spec.md) when a shared contract changes.
- Use synthetic test data. Exclude signing material, credentials, OAuth client files, local profiles, logs and personal paths. Review the staged diff before committing.
- For security concerns, use [private reporting](SECURITY.md).

## Releases · 发布维护

The desktop source lives on `main`. The [website](https://github.com/Only-AI-Company/Jinn/tree/gh-pages) lives on a separate `gh-pages` branch. Never copy a desktop checkout into that branch.

1. Update both package versions. Run the checks above, then create a lightweight `vX.Y.Z` tag at the verified commit. The [build workflow](.github/workflows/release-build.yml) builds Windows and Linux installers. If needed, dispatch it against that tag.
2. Create an empty release draft for the same tag. For a beta, mark it as a pre-release and confirm the tag is still correct.
3. Run [stage-release](.github/workflows/stage-release.yml) on `main` with the successful build run ID and tag. Verify both assets and SHA256SUMS.txt before publishing.
4. Test anonymous downloads. Update both READMEs and the website links. Check the live site on desktop and mobile. Keep signing identities and private credentials out of release artifacts.
