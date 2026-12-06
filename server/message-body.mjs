import { Schema } from "effect";

export const messageText = Schema.String.check(
  Schema.isMaxLength(65536),
  Schema.makeFilter(value => Boolean(value.trim()) || "Enter a message"),
);
const mentionList = Schema.Array(Schema.Struct({
  offset: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  length: Schema.Int.check(Schema.isGreaterThan(0)),
  peerId: Schema.String.check(Schema.isPattern(/^u:[1-9]\d*$/)),
})).check(Schema.isMaxLength(100));
export const mentions = Schema.optionalKey(mentionList);
export const encodedMentions = Schema.optionalKey(Schema.fromJsonString(mentionList));

export const validateMentionRanges = Schema.makeFilter(body => {
  const text = body.text ?? "";
  const splitsSurrogate = i =>
    /[\uD800-\uDBFF]/.test(text.charAt(i - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(i));
  let end = 0;
  for (const mention of body.mentions ?? []) {
    const next = mention.offset + mention.length;
    if (mention.offset < end || next > text.length || splitsSurrogate(mention.offset) || splitsSurrogate(next))
      return { path: ["mentions"], issue: "Invalid mention range" };
    end = next;
  }
  return true;
});

const content = { text: messageText, mentions };
const editContent = { text: Schema.String.check(Schema.isMaxLength(65536)), mentions };
const id = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}$/));
const threadId = Schema.optionalKey(Schema.NonEmptyString);
const quoteMessageId = Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(256)));
function decodeMessage(fields) {
  const decode = Schema.decodeUnknownSync(Schema.Struct(fields).check(validateMentionRanges), { onExcessProperty: "error" });
  return input => {
    const body = decode(input);
    return body.mentions?.length ? body : { ...body, text: body.text.trim() };
  };
}
export const editBody = decodeMessage(editContent);
export const sendBody = decodeMessage({ ...content, id: Schema.optionalKey(id), threadId, quoteMessageId });
export const queueBody = decodeMessage({ ...content, id, threadId, quoteMessageId });
