import { Schema } from "effect";
import { ApiError } from "./store.mjs";

const timestamp = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(253402214399));
const decodeSearch = Schema.decodeUnknownSync(Schema.Struct({
  q: Schema.Trim.check(Schema.isMaxLength(1024)),
  kind: Schema.optionalKey(Schema.Literals(["photos", "videos", "files", "audio", "links", "voice", "gifs"])),
  minDate: Schema.optionalKey(timestamp),
  maxDate: Schema.optionalKey(timestamp),
  fromPeerId: Schema.optionalKey(Schema.String.check(Schema.isBetweenLength(1, 128))),
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)),
  cursor: Schema.optionalKey(Schema.String.check(Schema.isBetweenLength(1, 2048))),
}));
export function searchOptions(params) {
  const values = Object.fromEntries(params);
  for (const key of ["minDate", "maxDate", "count"]) {
    if (key in values) values[key] = Number(values[key]);
  }
  const data = decodeSearch({ q: "", count: 50, ...values });
  if (
    !data.q &&
    !data.kind &&
    data.minDate === undefined &&
    data.maxDate === undefined &&
    !data.fromPeerId
  )
    throw new ApiError(400, "Enter a search term or filter");
  if (data.minDate !== undefined && data.maxDate !== undefined && data.maxDate < data.minDate)
    throw new ApiError(400, "Invalid date range");
  return data;
}
const media = {
  photos: ["photo", "album"],
  videos: ["video", "round"],
  files: ["file", "document"],
  audio: ["audio"],
  voice: ["voice"],
  gifs: ["animation"],
};
export function rocketSearchText(term, opts) {
  const day = (time) =>
    new Date(time * 1000).toISOString().slice(0, 10).split("-").reverse().join("/");
  const query = [
    term,
    opts.fromPeerId && "from:" + opts.fromPeerId,
    // Rocket.Chat starts "after" on the following day in the account timezone.
    // Widen the server window for timezone offsets; filterRocket applies exact instants.
    opts.minDate !== undefined && "after:" + day(opts.minDate - 2 * 86400),
    opts.maxDate !== undefined && opts.maxDate + 2 * 86400 < 253402300800 && "before:" + day(opts.maxDate + 2 * 86400),
    opts.kind === "links" && "has:url",
  ]
    .filter(Boolean)
    .join(" ");
  // chat.search requires a nonempty expression even for a media-only request.
  return query || "order:desc";
}
export function filterRocket(messages, opts) {
  return messages.filter(
    (m) =>
      (opts.minDate === undefined || m.timestamp >= opts.minDate * 1000) &&
      (opts.maxDate === undefined || m.timestamp < (opts.maxDate + 1) * 1000) &&
      (!opts.kind ||
        (opts.kind === "links"
          ? m.kind === "preview" || /https?:\/\//i.test(m.text)
          : media[opts.kind]?.includes(m.kind))),
  );
}
