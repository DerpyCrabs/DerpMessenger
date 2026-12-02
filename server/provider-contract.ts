export type ProviderSource = "Telegram" | "Rocket.Chat";

export interface ProviderCapabilities {
  readonly source: ProviderSource;
  readonly threads: boolean;
  readonly topics: boolean;
  readonly nativeFolders: boolean;
  readonly deleteForSelf: boolean;
  readonly starMessages: boolean;
  readonly pinDialogs: boolean;
  readonly mentions: boolean;
  readonly albums: boolean;
  readonly polls: boolean;
  readonly botWidgets: boolean;
  readonly rocketBlocks: boolean;
}

export const PROVIDER_CAPABILITIES: Record<ProviderSource, ProviderCapabilities> = {
  Telegram: {
    source: "Telegram",
    threads: true,
    topics: true,
    nativeFolders: true,
    deleteForSelf: true,
    starMessages: true,
    pinDialogs: true,
    mentions: true,
    albums: true,
    polls: true,
    botWidgets: true,
    rocketBlocks: false,
  },
  "Rocket.Chat": {
    source: "Rocket.Chat",
    threads: true,
    topics: false,
    nativeFolders: false,
    deleteForSelf: false,
    starMessages: true,
    pinDialogs: false,
    mentions: false,
    albums: false,
    polls: false,
    botWidgets: false,
    rocketBlocks: true,
  },
};

export interface ProviderRoom {
  id: string;
  name: string;
  type: string;
  summary?: string;
  unread?: number;
  unreadMark?: boolean;
  muted?: boolean;
  archived?: boolean;
  pinned?: boolean;
  pinnedOrder?: number;
  timestamp?: number | string;
}

export interface MessengerProvider {
  readonly capabilities?: ProviderCapabilities;
  rooms(): Promise<ProviderRoom[]>;
  history(peerId: string, opts: { count?: number; cursor?: string }): Promise<{ messages: unknown[]; cursor: string | null }>;
  send(peerId: string, text: string, opts?: Record<string, unknown>): Promise<unknown>;
  edit?(peerId: string, messageId: string, text: string, opts?: Record<string, unknown>): Promise<unknown>;
  remove?(peerId: string, messageId: string, revoke?: boolean): Promise<unknown>;
  react?(peerId: string, messageId: string, emoji: string, react: boolean): Promise<unknown>;
  read?(peerId: string): Promise<unknown>;
  unread?(peerId: string): Promise<unknown>;
  setMuted?(peerId: string, muted: boolean): Promise<unknown>;
  updates?(ids: readonly string[], callback: (event: Record<string, unknown>) => void, options: { signal: AbortSignal }): Promise<void> | void;
  logout(): Promise<unknown>;
  close?(): Promise<void> | void;
}
