type UnreadChat = {
  source: "Telegram" | "Rocket.Chat";
  type?: string;
  unread?: number;
  unreadMark?: boolean;
  unreadMentions?: number;
  userMentions?: number;
  groupMentions?: number;
  muteGroupMentions?: boolean;
  unreadThreads?: readonly string[];
  muted?: boolean;
  archived?: boolean;
};

// Each cell is one physical pixel in a standard 16 × 16 tab icon.
const glyphs: Record<string, string[]> = {
  "0": ["111", "101", "101", "101", "111"],
  "1": ["010", "110", "010", "010", "111"],
  "2": ["111", "001", "111", "100", "111"],
  "3": ["111", "001", "111", "001", "111"],
  "4": ["101", "101", "111", "001", "001"],
  "5": ["111", "100", "111", "001", "111"],
  "6": ["111", "100", "111", "101", "111"],
  "7": ["111", "001", "010", "010", "010"],
  "8": ["111", "101", "111", "101", "111"],
  "9": ["111", "101", "111", "001", "111"],
  "+": ["000", "010", "111", "010", "000"],
};

function counter(value: number, left: boolean, both: boolean) {
  if (!value) return "";
  const overflow = value > 99;
  const label = overflow ? (both ? "99" : "99+") : String(value);
  const width = label.length === 3 ? 12 : 8;
  const x = left ? 0 : 16 - width;
  const start = x + Math.floor((width - (label.length * 4 - 1)) / 2);
  let path = "";
  Array.from(label).forEach((digit, index) => {
    glyphs[digit].forEach((row, y) => {
      for (let column = 0; column < row.length; column++) {
        if (row[column] === "1") path += `M${start + index * 4 + column} ${9 + y}h1v1h-1z`;
      }
    });
  });
  // When both halves are occupied, fit the overflow mark above the last digit.
  if (both && overflow) {
    path += `M${x + 6} 6h1v1h1v1h-1v1h-1V8h-1V7h1z`;
  }
  const color = left ? "#1679ae" : "#bd304a";
  return `<g transform="scale(4)"><title>${left ? "Telegram" : "Rocket.Chat"}: ${value}</title><rect x="${x}" y="7" width="${width}" height="9" rx="1" fill="${color}"/>${both && overflow ? `<rect x="${x + 4}" y="5" width="4" height="4" rx="1" fill="${color}"/>` : ""}<path fill="white" d="${path}"/></g>`;
}

export function createTabIndicator(link: HTMLLinkElement | null, baseSvg: string) {
  const baseIcon = link?.href;
  let previous = "";
  return (chats: ReadonlyArray<UnreadChat>) => {
    let telegram = 0;
    let rocket = 0;
    for (const chat of chats) {
      if (chat.muted || chat.archived) continue;
      const base = Math.max(0, Math.trunc(chat.unread || 0));
      if (chat.source === "Telegram") {
        telegram += base + (!base && chat.unreadMark ? 1 : 0);
      } else if (chat.type && chat.type !== "Direct message") {
        const direct =
          chat.userMentions !== undefined
            ? Math.max(0, Math.trunc(chat.userMentions))
            : Math.max(0, Math.trunc(chat.unreadMentions ?? 0));
        const group =
          !chat.muteGroupMentions && chat.groupMentions
            ? Math.max(0, Math.trunc(chat.groupMentions))
            : 0;
        const threads = chat.unreadThreads?.length ?? 0;
        rocket += direct + group + threads;
      } else {
        const threads = chat.unreadThreads?.length ?? 0;
        const dmFallback = chat.type === "Direct message" && !base && !threads && chat.unreadMark ? 1 : 0;
        rocket += base + threads + dmFallback;
      }
    }
    const key = telegram + "/" + rocket;
    if (key === previous) return;
    previous = key;
    const unread = telegram + rocket;
    const platform = globalThis.navigator;
    const update = unread ? platform?.setAppBadge?.(unread) : platform?.clearAppBadge?.();
    void update?.catch(() => {});
    if (!link || !baseIcon) return;
    if (!telegram && !rocket) {
      if (link.href !== baseIcon) link.href = baseIcon;
      return;
    }
    const both = Boolean(telegram && rocket);
    const badges = counter(telegram, true, both) + counter(rocket, false, both);
    link.href = "data:image/svg+xml," + encodeURIComponent(baseSvg.replace("</svg>", badges + "</svg>"));
  };
}
