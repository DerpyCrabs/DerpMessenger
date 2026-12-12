export type ComposerScope = "main" | "thread";

export class ComposerState {
  editing = "";
  mediaId = "";
  replying = "";

  constructor(readonly chat: string, readonly parent: string) {}

  get key() {
    return JSON.stringify([this.chat, this.parent, this.editing]);
  }

  edit(id: string, mediaId = id) {
    this.editing = id;
    this.mediaId = mediaId;
    this.replying = "";
  }

  reply(id: string) {
    this.edit("");
    this.replying = id;
  }
}

export class Composers {
  private states = new Map<string, ComposerState>();

  get(chat: string, parent: string) {
    const key = JSON.stringify([chat, parent]);
    let state = this.states.get(key);
    if (!state) {
      state = new ComposerState(chat, parent);
      this.states.set(key, state);
    }
    return state;
  }

  discard(chat: string) {
    for (const [key, state] of this.states) {
      if (state.chat === chat) this.states.delete(key);
    }
  }
}
