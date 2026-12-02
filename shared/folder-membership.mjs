export function contains(f, chat) {
  if (f.exclude.chats.includes(chat.id)) return false;
  if (f.include.chats.includes(chat.id)) return true;
  if (
    (chat.muted && f.exclude.types.includes("Muted")) ||
    (!chat.unread && !chat.unreadMark && f.exclude.types.includes("Read")) ||
    (chat.archived && f.exclude.types.includes("Archived"))
  )
    return false;
  const type = ["Bot", "App"].includes(chat.type)
    ? "Bots"
    : chat.type === "Channel"
      ? "Channels"
      : chat.telegramPeer?.startsWith("u:") ||
          ["Direct message", "user", "direct", "dm"].includes(chat.type)
        ? (chat.isContact ?? chat.contact)
          ? "Contacts"
          : "Non-contacts"
        : "Groups";
  return f.include.types.includes(type);
}
