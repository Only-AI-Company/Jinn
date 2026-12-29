/** Shared contracts for the Skill asset manager: Pi native metadata, resources and safe edits. */

export interface SkillEntryView {
  readonly name: string;
  readonly source: string;
  readonly path: string;
  readonly description: string;
  /** `jinn`: Jinn's own, or one of its packages'. `global`: kept by another tool on this machine. */
  readonly origin: "jinn" | "global";
  /** Same-named skills this one is offered in place of; they are not loaded while the name is taken. */
  readonly hides?: readonly string[];
  /** Pi's native discovery facts, projected without leaking unrelated host data. */
  readonly baseDir?: string;
  readonly sourceInfo?: {
    readonly source: string;
    readonly scope: "user" | "project" | "temporary";
    readonly origin: "package" | "top-level";
    readonly baseDir?: string;
    readonly path: string;
  };
  readonly disableModelInvocation?: boolean;
  /** Whether the model prompt receives this skill after origin/global/disable rules. */
  readonly offeredToModel?: boolean;
  /** Package that owns this skill, bound by real path (never by display name). */
  readonly ownerExtensionId?: string | null;
  readonly ownerName?: string | null;
  readonly diagnostics?: readonly SkillDiagnosticView[];
  readonly collision?: {
    readonly name: string;
    readonly winnerPath: string;
    readonly loserPath: string;
    readonly winnerSource?: string;
    readonly loserSource?: string;
  } | null;
}

/** A proposed reusable method; it is not loaded by Pi until the Owner approves it. */
export interface SkillDraft {
  readonly id: string;
  readonly name: string;
  readonly content: string;
  /** Canonical task/job/artifact/etc. address that explains where this method came from. */
  readonly sourceRef: string;
  readonly createdAt: string;
}

export interface SkillDiagnosticView {
  readonly type: "warning" | "error" | "collision";
  readonly message: string;
  readonly path?: string;
  readonly collision?: {
    readonly name: string;
    readonly winnerPath: string;
    readonly loserPath: string;
    readonly winnerSource?: string;
    readonly loserSource?: string;
  };
}

export interface SkillFrontmatterView {
  readonly name: string | null;
  readonly description: string | null;
  readonly disableModelInvocation: boolean;
  readonly extra: Readonly<Record<string, unknown>>;
}

export interface SkillResourceNode {
  readonly path: string;
  readonly name: string;
  readonly kind: "file" | "directory";
  readonly sizeBytes?: number;
  readonly binary?: boolean;
  readonly secret?: boolean;
  readonly link?: boolean;
  readonly children?: readonly SkillResourceNode[];
}

export interface SkillDeleteImpact {
  readonly skillPath: string;
  readonly baseDir: string;
  readonly editable: boolean;
  readonly files: number;
  readonly directories: number;
  readonly resources: number;
  readonly linksSkipped: number;
  readonly offeredToModel: boolean;
  readonly disabledModelInvocation: boolean;
  readonly canDelete: boolean;
  readonly canRestore: boolean;
  readonly reason: string | null;
}

export interface SkillDetailView {
  readonly skill: SkillEntryView;
  readonly frontmatter: SkillFrontmatterView | null;
  readonly frontmatterError: string | null;
  /** Full entry file as stored, for the source view/editor. */
  readonly content: string;
  /** Markdown body without frontmatter, for the rendered view. */
  readonly body: string;
  readonly contentTruncated: boolean;
  readonly totalChars: number;
  readonly revision: string;
  readonly editable: boolean;
  readonly resources: readonly SkillResourceNode[];
  readonly resourceCount: number;
  readonly resourcesTruncated: boolean;
  readonly impact: SkillDeleteImpact;
  readonly diagnostics: readonly SkillDiagnosticView[];
}

export type SkillResourcePreview =
  | {
      readonly kind: "text";
      readonly relativePath: string;
      readonly path: string;
      readonly text: string;
      readonly truncated: boolean;
      readonly totalChars: number;
      readonly sizeBytes: number;
    }
  | {
      readonly kind: "image";
      readonly relativePath: string;
      readonly path: string;
      readonly mimeType: string;
      readonly dataUrl: string;
      readonly sizeBytes: number;
    }
  | {
      readonly kind: "unavailable";
      readonly relativePath: string;
      readonly path: string;
      readonly sizeBytes: number;
      readonly reason: string;
    };
