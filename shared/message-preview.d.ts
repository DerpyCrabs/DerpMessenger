export interface MessagePreviewLike {
  readonly kind?: string;
  readonly text?: string;
  readonly fileName?: string;
  readonly attachment?: string;
  readonly media?: {
    readonly kind?: string;
    readonly name?: string;
    readonly duration?: number;
  };
  readonly service?: {
    readonly text?: string;
  };
  readonly poll?: {
    readonly question?: string;
    readonly quiz?: boolean;
  };
  readonly story?: {
    readonly caption?: string;
    readonly expired?: boolean;
    readonly authorName?: string;
  };
  readonly contact?: {
    readonly firstName?: string;
    readonly lastName?: string;
  };
  readonly linkPreview?: {
    readonly title?: string;
    readonly siteName?: string;
    readonly url?: string;
  };
  readonly richMessage?: {
    readonly blocks?: readonly unknown[];
  };
  readonly raw?: Record<string, unknown>;
}

export function formatMessagePreview(
  message?: MessagePreviewLike | null,
  album?: readonly MessagePreviewLike[],
): string;
