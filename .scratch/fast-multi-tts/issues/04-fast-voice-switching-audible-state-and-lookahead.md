# 04: Latest-Wins Voice Switching, Audible Voice State & 2-Sentence Lookahead

**What to build:** Eliminate the 3-second voice-switch throttle in favor of a single latest-wins switch coordinator, expose distinct `selectedVoice`, `pendingVoice`, and playback-clock-driven `audibleVoice` state from the TTS engine, unify loopback lookahead to at most 2 upcoming sentences ahead of the audible cursor across paragraphs and chapters, isolate aborted cache promises, and disable blind client-side auto-retries on MiniMax/cloud timeouts to prevent double-billing.

**Blocked by:** 02: In-Repo Multi-Engine Local MLX TTS Hub & Strict Route Contract, 03: Multi-Window Safe Preset Seeding, Voice Refresh & Strict Local Privacy Lock

**Status:** ready-for-agent

- [ ] Rapid consecutive voice switches (e.g. A → B → C → A within 2 seconds, whether playing or paused, same-service or custom ↔ Edge) immediately stop old audio, abort prior synthesis requests via `AbortSignal`, and settle cleanly on the final clicked voice; stale/cancelled switches never overwrite persisted voice preferences, and paused switches remain paused.
- [ ] The TTS layer exposes three distinct reactive states—`selectedVoice` (saved intent), `pendingVoice` (target currently switching/loading, cleared once audible or failed), and `audibleVoice` (actual voice of the audio currently playing, updated strictly on the playback clock alongside sentence highlighting, with defined behavior when paused, loading, failed, or switching).
- [ ] For loopback custom endpoints (`127.0.0.1` / `localhost`), total upcoming synthesis lookahead across paragraph preloads, cross-chapter preloads, and chunk preparation is capped at most `2` sentences ahead of the audible cursor.
- [ ] In-flight cache promise sharing never attaches a fresh synthesis request to a promise whose `AbortSignal` is being aborted by a voice switch or seek.
- [ ] Client-side retry logic does not automatically retry ambiguous timeouts or non-idempotent cloud failures for MiniMax endpoints (end-to-end simulated upstream timeout triggers exactly `1` upstream call); speed adjustments (`0.5x–3.0x`) apply client-side with `0` extra synthesis calls.
- [ ] Unit tests verify rapid switching (playing & paused), preference persistence hygiene, audible-clock voice transitions, `<= 2` lookahead cap across paragraph/chapter boundaries, cache abort isolation, and single-call timeout behavior.
