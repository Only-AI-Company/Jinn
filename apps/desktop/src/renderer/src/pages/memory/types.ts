export interface TopicNoteSummary {
  readonly topic: string;
  readonly path: string;
  readonly updatedAt: string;
  readonly preview: string;
}

/** Draft of the topic note currently open in the notes tab dialog. */
export interface NoteDraft {
  readonly topic: string;
  readonly content: string;
  readonly isNew: boolean;
}
