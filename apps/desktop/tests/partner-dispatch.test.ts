import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttachmentService } from "../src/main/attachments/attachmentService";
import { PartnerDispatchService } from "../src/main/partners/partnerDispatchService";
import type { PartnerJobRecord } from "../src/shared/domain";
import type { JinnPaths } from "../src/main/storage/paths";
import type { ArtifactRepository } from "../src/main/storage/artifactRepository";

describe("PartnerDispatchService", () => {
  let root: string;
  let cwd: string;
  let attachments: AttachmentService;
  let artifacts: Pick<ArtifactRepository, "get">;
  let service: PartnerDispatchService;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "jinn-partner-dispatch-"));
    cwd = join(root, "workspace");
    mkdirSync(cwd, { recursive: true });
    attachments = new AttachmentService(join(root, "blobs"), join(root, "open-copies"));
    artifacts = { get: vi.fn(async () => null) };
    service = new PartnerDispatchService({ homeDir: root } as JinnPaths, attachments, artifacts as ArtifactRepository);
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function job(manifest: unknown, contextRefs: readonly string[], overrides: Partial<PartnerJobRecord> = {}): PartnerJobRecord {
    return {
      id: "job-test-1",
      parentThreadId: "thread-test-1",
      partnerId: "worker",
      runtime: "pi-session",
      prompt: "Summarize the selected materials",
      cwd,
      expectedOutput: "A concise summary with source references",
      contextRefs,
      dispatchManifestJson: JSON.stringify(manifest),
      externalSessionId: null,
      status: "running",
      resultSummary: null,
      artifacts: [],
      tokenUsageJson: null,
      createdAt: new Date(0).toISOString(),
      finishedAt: null,
      ...overrides,
    };
  }

  it("persists a path-free manifest and materializes only an explicitly selected attachment read-only", async () => {
    const bytes = Buffer.from("owner-selected reference material");
    const staged = await attachments.stageAttachment({
      fileName: "notes.txt",
      mimeType: "text/plain",
      dataBase64: bytes.toString("base64"),
    });
    const ref = `attachment:${staged.id}`;
    const manifest = await service.prepare({
      parentThreadId: "thread-test-1",
      objective: "Summarize the selected materials",
      expectedOutput: "A concise summary with source references",
      contextRefs: [ref, ref],
      cwd,
      authorizedWorkspaces: [cwd],
    });

    expect(manifest.resources).toHaveLength(1);
    expect(manifest.resources[0]?.ref).toBe(ref);
    expect(JSON.stringify(manifest)).not.toContain("blobPath");
    expect(JSON.stringify(manifest)).not.toContain(join(root, "blobs"));
    const dispatch = await service.materialize(job(manifest, [ref]), [cwd]);
    const stagedPath = join(cwd, ".jinn-partner-context", "job-test-1", "01-notes.txt");
    expect(readFileSync(stagedPath)).toEqual(bytes);
    expect(statSync(stagedPath).mode & 0o777).toBe(0o400);
    expect(statSync(join(cwd, ".jinn-partner-context", "job-test-1")).mode & 0o777).toBe(0o500);
    expect(dispatch.promptSuffix).toContain(stagedPath);
    expect(dispatch.promptSuffix).toContain("Expected output");
    dispatch.cleanup();
    expect(statSync(cwd).isDirectory()).toBe(true);
    expect(() => statSync(join(cwd, ".jinn-partner-context", "job-test-1"))).toThrow();
  });

  it("validates and materializes selected raster images for a local Partner runtime", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    const staged = await attachments.stageAttachment({ fileName: "diagram.png", mimeType: "image/png", dataBase64: png.toString("base64") });
    const ref = `attachment:${staged.id}`;
    const manifest = await service.prepare({ parentThreadId: "thread-test-1", objective: "Inspect the diagram", expectedOutput: null, contextRefs: [ref], cwd, authorizedWorkspaces: [cwd] });
    const dispatch = await service.materialize(job(manifest, [ref], { prompt: "Inspect the diagram", expectedOutput: null }), [cwd]);
    const copy = join(cwd, ".jinn-partner-context", "job-test-1", "01-diagram.png");
    expect(readFileSync(copy)).toEqual(png);
    expect(dispatch.promptSuffix).toContain("image/png");
    dispatch.cleanup();
  });

  it("copies only regular files inside the currently authorized workspace", async () => {
    const source = join(cwd, "requirements.md");
    writeFileSync(source, "requirements");
    const manifest = await service.prepare({
      parentThreadId: "thread-test-1",
      objective: "Review requirements",
      expectedOutput: null,
      contextRefs: [`file:${source}`],
      cwd,
      authorizedWorkspaces: [cwd],
    });
    const dispatch = await service.materialize(job(manifest, [`file:${source}`], { prompt: "Review requirements", expectedOutput: null }), [cwd]);
    const copy = join(cwd, ".jinn-partner-context", "job-test-1", "01-requirements.md");
    expect(readFileSync(copy, "utf8")).toBe("requirements");
    dispatch.cleanup();
  });

  it("rejects paths outside the authorized workspace and symlink escapes", async () => {
    const outside = join(root, "secret.txt");
    writeFileSync(outside, "private");
    await expect(service.prepare({
      parentThreadId: "thread-test-1",
      objective: "Read a file",
      expectedOutput: null,
      contextRefs: [`file:${outside}`],
      cwd,
      authorizedWorkspaces: [cwd],
    })).rejects.toThrow(/授权的工作区/);

    const link = join(cwd, "secret-link.txt");
    symlinkSync(outside, link);
    await expect(service.prepare({
      parentThreadId: "thread-test-1",
      objective: "Read a file",
      expectedOutput: null,
      contextRefs: [`file:${link}`],
      cwd,
      authorizedWorkspaces: [cwd],
    })).rejects.toThrow();
  });

  it("rejects local-network URLs and unsupported reference kinds", async () => {
    await expect(service.prepare({
      parentThreadId: "thread-test-1",
      objective: "Inspect a page",
      expectedOutput: null,
      contextRefs: ["url:http://localhost/admin"],
      cwd,
      authorizedWorkspaces: [cwd],
    })).rejects.toThrow(/HTTPS/);
    await expect(service.prepare({
      parentThreadId: "thread-test-1",
      objective: "Inspect a page",
      expectedOutput: null,
      contextRefs: ["memory:private"],
      cwd,
      authorizedWorkspaces: [cwd],
    })).rejects.toThrow(/不支持的伙伴上下文引用/);
  });

  it("resolves only artifacts owned by the parent thread and stages their verified file", async () => {
    const source = join(cwd, "result.md");
    writeFileSync(source, "artifact result");
    const artifact = {
      id: "artifact-1", runId: null, threadId: "thread-test-1", goalId: null, partnerJobId: null,
      kind: "document", title: "Result", location: source, mimeType: "text/markdown", sizeBytes: 15,
      producer: "test", status: "produced", summary: "test result", createdAt: new Date(0).toISOString(),
    };
    const artifactService = new PartnerDispatchService(
      { homeDir: root } as JinnPaths,
      attachments,
      { get: vi.fn(async () => artifact) } as unknown as ArtifactRepository,
    );
    const ref = "artifact:artifact-1";
    const manifest = await artifactService.prepare({ parentThreadId: "thread-test-1", objective: "Review the result", expectedOutput: null, contextRefs: [ref], cwd, authorizedWorkspaces: [cwd] });
    const dispatch = await artifactService.materialize(job(manifest, [ref], { prompt: "Review the result", expectedOutput: null }), [cwd]);
    const copy = join(cwd, ".jinn-partner-context", "job-test-1", "01-Result");
    expect(readFileSync(copy, "utf8")).toBe("artifact result");
    dispatch.cleanup();

    const foreignArtifactService = new PartnerDispatchService(
      { homeDir: root } as JinnPaths,
      attachments,
      { get: vi.fn(async () => ({ ...artifact, threadId: "another-thread" })) } as unknown as ArtifactRepository,
    );
    await expect(foreignArtifactService.prepare({ parentThreadId: "thread-test-1", objective: "Review", expectedOutput: null, contextRefs: [ref], cwd, authorizedWorkspaces: [cwd] })).rejects.toThrow(/当前对话/);
  });

  it("fails closed if a selected file changes after the manifest is confirmed", async () => {
    const source = join(cwd, "design.md");
    writeFileSync(source, "version one");
    const ref = `file:${source}`;
    const manifest = await service.prepare({
      parentThreadId: "thread-test-1",
      objective: "Review the design",
      expectedOutput: null,
      contextRefs: [ref],
      cwd,
      authorizedWorkspaces: [cwd],
    });
    writeFileSync(source, "version two");
    await expect(service.materialize(job(manifest, [ref], { prompt: "Review the design", expectedOutput: null }), [cwd])).rejects.toThrow(/发生变化/);
    expect(() => statSync(join(cwd, ".jinn-partner-context"))).toThrow();
  });

  it("includes only an explicit HTTPS URL without fetching it in the host", async () => {
    const ref = "url:https://example.com/spec";
    const manifest = await service.prepare({
      parentThreadId: "thread-test-1",
      objective: "Review the public specification",
      expectedOutput: null,
      contextRefs: [ref],
      cwd,
      authorizedWorkspaces: [cwd],
    });
    const dispatch = await service.materialize(job(manifest, [ref], { prompt: "Review the public specification", expectedOutput: null }), [cwd]);
    expect(dispatch.promptSuffix).toContain("https://example.com/spec");
    expect(() => statSync(join(cwd, ".jinn-partner-context"))).toThrow();
    dispatch.cleanup();
  });
});
