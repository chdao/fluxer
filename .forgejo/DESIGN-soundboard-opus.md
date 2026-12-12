# Soundboard sounds as Ogg Opus

Branch `soundboard-opus` of `charles/fluxer`, cut from `origin/main` at `ec5990581`. Nothing here has
been pushed, deployed or run against production by an agent.

Soundboard sounds were stored as uploaded. The web app's trimmer always uploads 16-bit PCM WAV, so every
production sound is a `.wav` of 0.6 to 4.1 MB. They are now re-encoded as Ogg Opus (48 kHz, 96 kb/s for
stereo, 64 kb/s for mono), about 10 to 15 times smaller, and a one-time command converts the sounds already
stored.

## What existed and what changed

- **URL and storage scheme (unchanged).** Each row of `guild_soundboard_sounds` stores `hash`,
  `extension`, `content_type` and `size_bytes`. The object key is
  `soundboard-sounds/<guild_id>/<hash>.<extension>` in the cdn bucket
  (`SoundboardMappers.soundboardSoundS3Key`), and the API returns the full URL as `url` in every sound object
  (REST list, `GUILD_SOUNDBOARD_SOUND_*`, `VOICE_CHANNEL_EFFECT_SEND`). The extension is data, not a
  constant: nothing in the API, media proxy, gateway or web app hard-codes `.wav`. The web app plays
  `sound.url` as given. The media proxy already served `soundboard-sounds/<digits>/<alnum>.{mp3,ogg,m4a,wav}`
  raw, with the stored content type. **No URL or schema change was needed:** a converted sound simply gets
  `extension = 'ogg'`, `content_type = 'audio/ogg'` and an `.ogg` URL.
- **Hash.** The hash is still the first 16 hex digits of the md5 of the **uploaded** bytes, not of the stored
  bytes. Because of that, the conversion writes `<hash>.ogg` right next to the original `<hash>.wav`, and
  rollback only has to point the row back. The encoder runs in bit-exact mode, so the same upload always
  produces the same bytes.
- **Encoder: a new media proxy route, `POST /_transcode_audio`.** The media proxy already links FFmpeg
  (libavformat, libavcodec, libavfilter), decodes every audio format the API accepts for its
  `/_metadata` and `/_audio_duration` probes, and has the Ogg muxer. The new native shim
  `fluxer_media_proxy/src/native_shim/av_audio_opus.c` decodes the first audio stream of the untrusted
  input. It uses the same demuxer and decoder allow-lists, deadline and 32-stream cap as the strip and
  duration paths. It then resamples to 48 kHz and keeps mono as mono, downmixing anything else to stereo
  (`aresample` plus `aformat`), encodes Opus, and muxes Ogg into memory. It caps the input at 600 s and
  the output at 32 MB, with a 30 s deadline. The response body is the Ogg file, with
  `x-fluxer-audio-channels` and `x-fluxer-audio-duration-seconds` headers. It uses the same internal
  bearer auth as the other `/_` routes.
  - **libopus.** The image's FFmpeg is built from source by `tools/install-native-deps.sh`, which did not
    enable libopus. It now passes `--enable-libopus` when the `opus` pkg-config module is present. The
    media proxy Dockerfile installs `libopus-dev` (native and builder stages) and `libopus0` (runtime),
    and sets `FLUXER_REQUIRE_LIBOPUS=1` so the image build fails rather than ship without libopus. Without
    libopus (dev containers, the upstream monolith bundle), the shim falls back to FFmpeg's built-in Opus
    encoder, which is lower quality and flagged experimental. The install script now requires that
    encoder too.
  - **Rejected alternatives.**
    - The ffmpeg CLI in the API image would add a few hundred MB from Debian's `ffmpeg`, and it would decode
      untrusted media in the API process, outside the media proxy's sandboxing and limits.
    - A wasm/JS encoder would need its own decoders for mp3/m4a, a resampler and an Ogg muxer.
    - The API image had no audio tooling at all, only `ots-sanitize`.
- **Upload path (`SoundboardService.processAudio`).** The order is unchanged up to the new last step:
  1. base64 decode;
  2. the 20 MiB limit;
  3. the `/_metadata` format check;
  4. the duration check (100 ms to 30 s) from `/_audio_duration`.

  Input that is not audio, or is out of range, is rejected with the same errors as before. Only audio that
  passed all four checks reaches the new step: re-encoding through `/_transcode_audio`
  (`SoundboardAudioEncoding.ts`). If the media proxy cannot do it (an older media proxy without the route,
  or an encoder failure), the upload is stored as it came, as before, and a warning is logged. A
  half-deployed stack therefore keeps working, but such a sound stays WAV until the conversion is run
  again. `duration_ms` is still the validated duration of the upload.
- **Entrance sounds** are a separate service and are not changed.

## Clients

- **Web app and desktop (Electron/Chromium).** All soundboard playback (play, preview, received effects)
  goes through `VoiceSoundEffectPlayback.fetchBuffer`: `fetch(url)` then `AudioContext.decodeAudioData`.
  Chromium decodes Ogg Opus. No client change.
- **Safari / WebKit: wasm fallback.** I could not confirm that Safari's `decodeAudioData` decodes **Ogg**
  Opus in any version; WebKit has a long history of Opus gaps (WebM Opus only in `<audio>` in Safari 15,
  `decodeAudioData` failures, mapping-family bugs as late as Safari 27). So the web app now falls back to
  its own decoder (`fluxer_app/src/features/voice/utils/OggOpusDecode.ts`):
  - `decodeAudioDataWithOpusFallback(ctx, bytes)` calls the native `decodeAudioData` first. Only if that
    rejects **and** the bytes start with `OggS` does it demux the Ogg file itself (first logical stream,
    OpusHead channel mapping families 0 and 1) and decode the packets with libopus compiled to wasm.
  - The decoder is `opus-decoder` 0.7.12 (MIT). Its dependencies are `@wasm-audio-decoders/common` and
    `simple-yenc` (MIT) and `@eshaz/web-worker` (Apache-2.0, the worker shim of the Web Worker variant,
    which the app does not use). It is loaded with a dynamic `import()` on that failure path only, as its
    own chunk: about 88 KB minified, 67 KB gzipped (the wasm is embedded). Chromium and Firefox never
    download it. `ogg-opus-decoder` was not used: it pulls in an 8 MB `opus-ml` package and the
    LGPL `codec-parser`, and the Ogg demuxing needed here is about 80 lines.
  - Pre-skip is trimmed by the decoder and end padding by the last page's granule position, so the
    `AudioBuffer` (48 kHz, the file's channel count) has the exact duration, and it plays as usual.
  - Used by every fetch-and-decode path for these sounds: `VoiceSoundEffectPlayback.fetchBuffer`
    (soundboard play, preview, received effects, entrance sounds) and the upload trimmer
    (`EntranceSoundTrimmerModal`, shared by soundboard and entrance uploads), so a Safari user can also
    pick a local `.opus`/`.ogg` file to upload.
  - Not covered: Ogg **Vorbis** (the fallback rejects non-Opus Ogg with the native error, as before),
    and other `decodeAudioData` callers (voice messages, stage waiting music, TTS).
  - **Not verified in a real WebKit**: no WebKit browser (Playwright WebKit or Safari) is available on
    the machine it was written on. The unit test mocks a `decodeAudioData` that detaches the buffer and
    rejects, as WebKit would. Test a soundboard sound on macOS and iOS Safari before relying on it.
- **Flaxative.**
  - Nightlies with the Opus decoder (sniffed by magic bytes) play `.ogg` sounds.
  - Older builds decode with symphonia, which demuxes Ogg but has no Opus decoder. `clip::decode`
    returns `ClipError::Unsupported`, and the app logs `a sound could not be played` and sends
    `ClipFinished`, so the soundboard UI does not hang (`apps/fluxer/src/audio_rt.rs` in the local
    checkout). The user hears nothing for that sound and sees no error. Nothing crashes, and WAV sounds
    still play.
  - Two kinds of sound are affected on an old build: every sound uploaded after the server change, and,
    after the conversion, every converted sound.
  - Rolling back the conversion makes old builds hear converted sounds again. Sounds uploaded after the
    change have no WAV to roll back to.

## Deploy order

1. **Flaxative nightly with Ogg Opus decoding**, published and picked up by users.
2. **This server change**: the media-proxy image (libopus and `/_transcode_audio`) and the api image.
   Deploy the media proxy first, or together with the API. An API without a matching media proxy stores
   WAV, and nothing breaks. New uploads are Opus from now on. Existing sounds are untouched.
3. **The conversion**, below: first the dry run, then the real run.

## Conversion: `MigrateEntrypoint soundboard-opus`

The command is in the api image as `dist/MigrateEntrypoint.js` and is never run automatically. It uses
the pod's own config, so it needs the same database backend (Postgres KV or Cassandra), cdn bucket and
media proxy as the API. Run it in a running api (or worker) pod; `<ns>` and `<api>` are the namespace and
the api deployment in the production manifests:

```sh
# 1. Dry run: reads every sound and encodes it through the media proxy, writes nothing.
kubectl -n <ns> exec deploy/<api> -- node dist/MigrateEntrypoint.js soundboard-opus --dry-run \
  > soundboard-opus-dry-run.json
# One "would-convert" line per sound on stderr. The JSON report on stdout has
# scanned / changed / skipped / failed, bytes_before and bytes_after.

# 2. Optional: one guild first (repeat --guild for several).
kubectl -n <ns> exec deploy/<api> -- node dist/MigrateEntrypoint.js soundboard-opus --guild <guild_id> \
  > soundboard-opus-guild.json

# 3. Everything.
kubectl -n <ns> exec deploy/<api> -- node dist/MigrateEntrypoint.js soundboard-opus \
  > soundboard-opus-run.json
```

What a run does for each row of `guild_soundboard_sounds`:

- **Already `ogg`.** It is skipped. A stored Ogg that is not Opus (Vorbis) is reported and left alone,
  because converting it would overwrite its original.
- **Anything else** (`wav`, `mp3`, `m4a`). The run:
  1. reads `soundboard-sounds/<guild>/<hash>.<ext>`;
  2. encodes it through `/_transcode_audio`;
  3. writes `soundboard-sounds/<guild>/<hash>.ogg` (`audio/ogg`);
  4. re-reads the row, and if it is unchanged, upserts it with `extension = 'ogg'`,
     `content_type = 'audio/ogg'`, the new `size_bytes` and `version + 1`. Name, volume, emoji, uploader
     and duration are kept.
- **The original object is never deleted.**
- A row that was edited or deleted during the run is skipped. A sound that cannot be read or encoded is
  recorded as `failed`, and the run carries on.
- Exit code 0 means no failures. 3 means some sounds failed (see the report); run the command again after
  fixing the cause.
- **Idempotent.** A second run skips everything already converted, and an interrupted run can simply be
  run again.
- **Connected clients.** No gateway event is sent. They keep the old `.wav` URL, which still works, until
  they reload the soundboard list (next session, or any edit of the sound).

### Rollback

```sh
kubectl -n <ns> exec deploy/<api> -- node dist/MigrateEntrypoint.js soundboard-opus --rollback --dry-run
kubectl -n <ns> exec deploy/<api> -- node dist/MigrateEntrypoint.js soundboard-opus --rollback
```

- For each `ogg` row, rollback looks for the original next to it: `<hash>.wav`, then `.mp3`, then `.m4a`.
  If one exists, the row is pointed back at it (extension, content type, that object's size, version + 1).
  It needs no manifest, and it is idempotent.
- Sounds uploaded after the server change have no original and are skipped. To stop new uploads from being
  Opus, roll back the api image too: the previous image stores uploads as they come.
- The `.ogg` objects stay, so converting again reuses them.

### Afterwards

- **Delete cleanup.** Deleting a converted sound purges only `<hash>.ogg` (`ExpressionAssetPurger` uses the
  row's extension). Its `.wav` original stays in the bucket.
- **Removing the originals.** Once the conversion is confirmed (at least one Flaxative release later),
  the WAV originals can be removed by hand. That is about 30 objects and roughly 60 MB. No tooling for it
  is included, on purpose.

## Tests

- `fluxer_media_proxy`:
  - `media_process::audio_opus` tests:
    - stereo 44.1 kHz WAV becomes stereo Ogg Opus at least 8 times smaller (a pure tone, the worst case),
      with the right duration, decoded back by the existing duration probe;
    - mono stays mono, and 5.1 is downmixed to stereo;
    - the output is deterministic;
    - an Ogg Opus can be transcoded again;
    - garbage and truncated input are rejected;
    - the duration and output limits are enforced.
  - Route tests: `/_transcode_audio` requires auth, returns `audio/ogg` with the headers, and rejects a PNG.
- `fluxer_api`:
  - `SoundboardService.test.ts`: the upload is stored as `.ogg`/`audio/ogg` under the upload's hash; the
    WAV fallback works when the media proxy cannot encode; audio that fails validation is never encoded.
  - `SoundboardOpusConversion.test.ts`: convert, dry run, idempotence, Vorbis left alone, failures, a row
    edited mid-run, the guild filter, rollback, rollback dry run, Opus-native rows on rollback, argument
    parsing.
  - `SoundboardRoutes.test.ts`, through the API test harness: a WAV upload comes back with an `.ogg` URL;
    a seeded legacy WAV row is converted (the repository's full-table scan, paged), listed with its `.ogg`
    URL with the WAV kept, then rolled back.
- `fluxer_app` (`pnpm --filter fluxer_app test`, its first unit tests, using the shared
  `tsconfigs/vitest.base.mts`): `OggOpusDecode.test.ts` with a committed 2.4 KB fixture
  (`__fixtures__/stereo-500ms.opus.ogg`, 0.5 s stereo 440/660 Hz, libopus 32 kb/s): demuxing; a mocked
  `decodeAudioData` that rejects makes the wasm fallback produce a 2-channel, 48 kHz, 0.500 s buffer with
  audio on both channels; a working native decode is used as is; non-Ogg errors are rethrown; non-Opus
  Ogg is rejected.
