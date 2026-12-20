import {emojiEntries, emojiGroups} from "../telegram/src/ui/composer/emojiData.ts";
import { mkdir, writeFile, rename } from "node:fs/promises";
import { SHORTCODES, displayReaction, rocketReaction } from "../client/emoji-shortcodes.ts";

const display = {};
const reverse = {};
for (const [name, symbol] of Object.entries(SHORTCODES)) {
  const key = `:${name}:`;
  display[key] = displayReaction(key);
  reverse[symbol] = rocketReaction(symbol);
  const plain = symbol.replaceAll("\uFE0F", "");
  reverse[plain] = rocketReaction(plain);
}
await mkdir("target", { recursive: true });
const temp = `target/emoji-${process.pid}.json`;
await writeFile(temp, JSON.stringify({ display, reverse, emojiEntries, emojiGroups, popular: ["👍", "❤️", "😂", "🔥", "🥰", "🙏", "🎉", "👀"] }));
await rename(temp, "target/emoji.json");
