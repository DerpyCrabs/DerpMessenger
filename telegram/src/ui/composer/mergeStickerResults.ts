import type { TelegramSticker, TelegramStickerSearchPage } from '../../telegram/types';

export function mergeStickerResults(
  local: readonly TelegramSticker[],
  pages: readonly TelegramStickerSearchPage[],
) {
  return [
    ...new Map(
      [...local, ...pages.flatMap((page) => page.stickers)].map((sticker) => [sticker.id, sticker]),
    ).values(),
  ];
}
