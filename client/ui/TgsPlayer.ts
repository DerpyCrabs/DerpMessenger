import { previewBlob } from './expression-preview';
import { Component, Mount, UiSchema } from '@effect/ui';
import { Html } from '@effect/ui/html';
import { Effect, Schema } from 'effect';
import { gunzipSync, strFromU8 } from 'fflate';

const play = Mount.make(
  'Play Telegram sticker animation',
  { args: { source: Schema.String } },
  (element: HTMLDivElement, { source }) =>
    Effect.scoped(
      Effect.gen(function* () {
        let animation: { destroy(): void; pause(): void; play(): void } | undefined;
        let visible = false;
        let allowLoad: () => void;
        const firstFrame = new Promise<void>(resolve => { allowLoad = resolve; });
        const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
        const update = () => {
          if (visible && !motion.matches) animation?.play();
          else animation?.pause();
        };
        const observer =
          'IntersectionObserver' in window
            ? new IntersectionObserver(
                ([entry]) => {
                  visible = Boolean(entry?.isIntersecting);
                  if (visible) allowLoad();
                  update();
                },
                { rootMargin: '80px' },
              )
            : undefined;
        observer?.observe(element);
        motion.addEventListener('change', update);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            observer?.disconnect();
            motion.removeEventListener('change', update);
            animation?.destroy();
            element.replaceChildren();
          }),
        );
        // Opening a pack should not download and parse every offscreen animation.
        if (observer && element.closest('.expression-picker')) {
          yield* Effect.promise(() => firstFrame);
        }
        const download = element.closest('.expression-picker')
          ? previewBlob(source, !!element.closest('.sticker-rail'))
          : Effect.tryPromise({
              try: async (signal) => {
                const response = await fetch(source, { signal });
                if (!response.ok) throw new Error(`Animation HTTP ${response.status}`);
                return response.blob();
              },
              catch: (cause) => new Error('Animation unavailable', { cause }),
            });
        const data = yield* download.pipe(
          Effect.flatMap((response) => Effect.tryPromise({
            try: async () => {
              const bytes = await response.arrayBuffer();
              if(bytes.byteLength>65536) throw new Error('Invalid Telegram sticker size');
              const animationData = JSON.parse(strFromU8(gunzipSync(new Uint8Array(bytes),{out:new Uint8Array(4*1024*1024)})));
              if(animationData.assets?.some((asset: {p?:string;u?:string})=>asset.p || asset.u))
                throw new Error('External assets are unavailable for Telegram stickers');
              const { default: lottie } = await import('lottie-web/build/player/lottie_light');
              return { animationData, lottie };
            },
            catch: (cause) => new Error('Invalid animation', { cause }),
          })),
          Effect.catch(() =>
            Effect.sync(() => {
              element.dataset.error = 'true';
              return undefined;
            }),
          ),
        );
        if (data) {
          delete element.dataset.error;
          animation = data.lottie.loadAnimation({
            container: element,
            renderer: 'svg',
            loop: true,
            autoplay: false,
            animationData: data.animationData,
          });
          update();
        }
        return yield* Effect.never;
      }),
    ).pipe(Effect.as(Component.noop)),
);

export function createTgsPlayer() {
  return Html.component({
    name: 'TgsPlayer',
    props: Schema.Struct({ source: Schema.String, label: Schema.String }),
    model: Schema.Struct({}),
    message: UiSchema.TaggedEnum({}),
  }).make({
    init: () => ({}),
    update: ($) => $.model,
    view: (h) =>
      h.div
        .class('tgs-player')
        .attr('role', 'img')
        .attr('aria-label', h.props.label)
        .onMount(play({ source: h.props.source })),
  });
}

export const TgsPlayer=createTgsPlayer();
