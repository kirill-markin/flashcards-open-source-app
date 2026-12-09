export type PostReviewPromptIdentity = Readonly<{
  accountId: string | null;
  identityKey: string;
  isGuest: boolean;
  isSessionVerified: boolean;
  workspaceId: string | null;
}>;

export type PostReviewPromptContext = PostReviewPromptIdentity & Readonly<{
  generation: number;
  isMounted: boolean;
}>;

// Arbitration continues to the next configured prompt on `skipped`.
export type ReviewPromptDecision = Readonly<{
  kind: "cancelled" | "opened" | "skipped";
}>;
