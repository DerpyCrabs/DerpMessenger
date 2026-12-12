// Merge invalidations within one event burst, keeping account and chat scope independent.
export function createSyncScheduler(
  signal: AbortSignal,
  activeChat: () => string,
  refreshWorkspace: (accountId?: string) => void,
  refreshHistory: () => void,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const chats = new Set<string>();
  const accounts = new Set<string | undefined>();
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  return (workspace: boolean, chatId?: string, accountId?: string) => {
    if (signal.aborted) return;
    if (workspace) accounts.add(accountId);
    if (chatId) chats.add(chatId);
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      const updateWorkspace = accounts.size > 0;
      const account = accounts.size === 1 ? accounts.values().next().value : undefined;
      const updateHistory = chats.has(activeChat());
      accounts.clear();
      chats.clear();
      if (updateWorkspace) refreshWorkspace(account);
      if (updateHistory) refreshHistory();
    }, 80);
  };
}
