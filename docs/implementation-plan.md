# Implementation plan and worklog

How and in what order we build what [architecture.md](architecture.md) specifies, plus a record of what
we did. If work here shows the contract is wrong, change the architecture first and log why.

## Status

| Milestone | State | Blocked on |
|---|---|---|
| Design documents | Revised 2026-12-23 with the decisions below | |
| M0 Scaffold | Published 2026-12-23 | Airplane-mode check on a phone |
| M1 Audio probe | Built; T1, T2 and T3 pass Gate 1 on path 0 | Which speaker T2 uses (K1); `LINK` from T2 at 1 m will show whether it matters |
| M2 Physical layer | Built and audited 2026-12-23; first real links 2026-12-25, T1 and T3 both ways at 0.3 m, all profiles pass | Gate 2: 1 m passes both ways with T3's top edge toward T1, but not T1 to T3 with T3 turned round (K3). **Fails hand-held over a hard floor**, so profile E was added. Left: E hand-held, 2 m, T2 |
| M3 Link and session | Built 2026-12-26; runs on real phones: `NET` with two devices and first matches | Gate 3: one of the two-device runs lost 22% from T2 to T1; 3 and 4 devices untested. Gate 2 is still open too |
| M4 Falling blocks, solo | Built 2026-12-23; tested only in Node and headless Firefox | Tuning on real phones |
| M5 Versus | Rules and bots built 2026-12-23; matches over sound built 2026-12-26; a few real two-player matches went well | Gate 3, then Gate 4 on real phones |
| M6 Hardening | Not started | M5 |
| M7 More games | *Trios* built 2026-12-23 and *Updraft* 2026-12-31, solo and against bots; *Updraft* tuned with bots and after first tries by the user, not yet played over sound on real phones | Tuning on real phones |

## Decisions

| # | Decision | Date |
|---|---|---|
| D1 | Standard falling-block gameplay, with original name, art and sound in a minimal geometric style | 2026-12-23 |
| D2 | License is GPLv3 or later | 2026-12-23 |
| D3 | Public GitHub repository named `ultrasonic-games` | 2026-12-23 |
| D4 | Test devices are as listed below | 2026-12-23 |
| D5 | Game 1 is named *Quads*. The name is deliberately generic and need not be unique | 2026-12-23 |
| D6 | All devices use built-in microphones and speakers; external audio is out of scope | 2026-12-23 |
| D7 | Personal, non-commercial project for friends; no work aimed at scale or a wide range of devices | 2026-12-23 |
| D8 | Use the lowest transmit level that gives a reliable link; ask for moderate, not maximum, media volume | 2026-12-23 |
| D9 | *Quads* follows the versus rules of Tetris 99 where they fit 2–6 players; name, look, sound and wording stay original (D1) | 2026-12-23 |
| D10 | Game 2 is *Trios*: block swapping in the manner of Tetris Attack, with the same versus rules as *Quads* | 2026-12-23 |
| D11 | What two games need lives in one shared place (architecture section 8.1), moved there when the second needs it, not before | 2026-12-23 |
| D12 | Game 3 is *Updraft*: an original game of the block-launching kind, with its own name, shapes, rules and numbers, and the same versus rules as the others | 2026-12-31 |

### Test devices

| ID | Device | Browser | Used for |
|---|---|---|---|
| T1 | Samsung Galaxy A53, Android 16 | Firefox 163 | Main device; every gate |
| T2 | Older iPhone with a home button, exact model and iOS version to be confirmed | Safari 26 | iPhone routing (K1) and band (K2) |
| T3 | iPad mini (5th generation), iPadOS 26.5 | Safari 26 | Tablet speakers and layout; third player |
| T4 | Linux laptop | Firefox | Fourth player; independent recordings of what phones emit |

Record exact models and OS versions with the first field results. Also run `ENV` and `LOOP` in Chrome on T1:
it uses a different microphone preset, so a difference between the browsers tells us which one is at fault.

**Coverage gap:** no device here is a recent iPhone on iOS 27, where K1 was reported. A pass on T2 does not
clear K1 for newer iPhones. If a friend has one, run `ENV` and `LOOP` on it before relying on it for a game.

Two phrases in the original project notes were interpreted: "highest latency" as lowest latency, and
"shortest bandwidth" as narrowest frequency band.

## Risks

| # | Risk | Evidence | Response |
|---|---|---|---|
| K1 | **iPhones may play through their built-in call speaker (the quiet one above the screen, used for phone calls) instead of the loudspeaker, or crackle, while the microphone is open.** This could stop iPhones from working at all | [WebKit 326286](https://bugs.webkit.org/show_bug.cgi?id=326286), open: on iOS 27, echo cancellation on crackles; off is clean, but several reports say output moves to the call speaker. One reporter still got the loudspeaker | Test first (Gate 1), across all audio paths |
| K2 | Some phones may filter or attenuate the band | Published iPhone 7/8 measurements show loss above about 19 kHz ([SonicPACT](https://arxiv.org/pdf/2012.04770)). A WebKit low-pass with echo cancellation off was [reported fixed](https://bugs.webkit.org/show_bug.cgi?id=192932) | `LOOP` sweep; lower the band if needed |
| K3 | Strong echo when phones do not face each other | All profiles fail in the simulated "hard" room | Placement guidance in the lobby; profile R; range limit |
| K4 | Copyright or trade-dress claim over a close Tetris copy | [Tetris v. Xio](https://docs.justia.com/cases/federal/district-courts/new-jersey/njdce/3:2009cv06115/235418/61) (2012) protected expression such as piece shapes, board dimensions and bright piece style, but not the rules | Decision D1 and architecture section 8.6: original look, and pieces drawn as single outlines. The standard shapes and 10×20 board remain, so some risk does too, accepted for a small non-commercial project (D7); both are data and easy to change. Not legal advice |
| K5 | Clicks or tones audible, especially to children and pets | Many younger people hear 17–19 kHz | Single tone, smooth ramps, user-visible notice; ask testers |
| K6 | iOS may delete offline files after about a week without use | Safari storage policy (from memory; confirm in M6) | Ask players to install to the home screen |

On Android, Chromium uses the voice-call microphone preset only when echo cancellation is on
([source](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/media/audio/android/aaudio_stream_wrapper.cc)),
so turning it off should help. Firefox chooses between the voice-recognition and camcorder presets instead
([source](https://github.com/mozilla/cubeb/blob/master/src/cubeb_aaudio.cpp)). Firefox on Android has
`setSinkId` disabled and limits the audio session API to Nightly builds, so only audio paths 0 and 3 apply
there. Versions before 148, which has the
[sample-rate fix](https://bugzilla.mozilla.org/show_bug.cgi?id=1674892) cannot connect a microphone to a
context running at a different rate.
None of this has been tested on a device.

## Why a custom modem

From ggwave's source, its fastest ultrasonic mode sends 16 marker frames before and after each message
(341 ms each) and three bytes per 64 ms. Our 7-byte frame would take about 1.0 s. A fixed-length frame
in a known slot needs no length field or end marker and takes 0.21 s. We use ggwave (MIT) only as a reference.

## Waveform simulation, 2026-12-23

A throwaway model compared waveforms before we fixed the profiles. **It is not evidence about real phones.**

Model: complex baseband at 6 kHz; direct path plus decaying random echo; the previous slot's echo
overlapping the frame; white noise; preamble search of ±10 ms. SNR is a full-scale tone's direct-path
power over noise in 2 kHz, so waveforms are compared at equal peak level. Not modelled: speaker and
microphone response, automatic gain, clipping, or timing faults.

- *near*: direct path 6 dB above echo, 0.20 s decay
- *room*: direct path equal to echo, 0.25 s decay
- *hard*: direct path 5 dB below echo, 0.35 s decay

Frame loss in %, still / hand moving at 0.5 m/s:

| Waveform | Slot | near, 0 dB | room, 3 dB | room, 6 dB | room, 20 dB | hard, 20 dB |
|---|---|---|---|---|---|---|
| **N**: 8 tones, 2 kHz | 211 ms | 8.4 / 8.4 | 20.0 / 24.0 | 6.0 / 7.2 | 0.4 / 0.4 | 98.4 / 97.2 |
| **R**: 16 tones, 2 kHz | 291 ms | 0 / 0 | 0.4 / 1.2 | 0 / 0 | 0 / 0 | 84.8 / 86.4 |
| **W**: 16 tones, 3 kHz | 208 ms | 0 / 0.4 | 1.2 / 0.8 | 0 / 0 | 0 / 0 | 79.2 / 82.4 |
| Rejected: 4 tones at once, 1.5 kHz | 213 ms | 100 / 100 | 100 / 100 | 96 / 95 | 34 / 57 | not run |

N, R and W used 250 frames per cell, so 0 means below about 1.2%. The rejected waveform used 100.

Repeated with the production modem at 48 kHz (`node tools/sim-link.mjs 250`), same rooms and units:

| Profile | near, 0 dB | room, 3 dB | room, 6 dB | room, 20 dB | hard, 20 dB | bounce, 3 dB | bounce, 20 dB |
|---|---|---|---|---|---|---|---|
| **N** | 11.2 / 13.2 | 23.2 / 22.8 | 6.4 / 6.8 | 1.6 / 0 | 98.4 / 99.2 | 7.2 / 11.6 | 0 / 0 |
| **R** | 0 / 0 | 0.8 / 0.8 | 0.4 / 0 | 0 / 0 | 85.6 / 88.4 | 0 / 0 | 0 / 0 |
| **W** | 0.4 / 0.4 | 1.2 / 0.4 | 0.8 / 0.4 | 0 / 0 | 77.2 / 81.6 | 0.4 / 0.8 | 0 / 0 |

*bounce* is *near* plus one reflection 5 ms later and 5 dB louder than the direct sound, as when a phone faces away.

Conclusions from the first model, which the second bears out:

- Sending several tones at once loses peak level and hits an echo floor that more volume does not fix.
- N is the provisional default because it is fast and narrow. R and W are both more robust: R costs
  38% more time, and W costs 1 kHz more bandwidth at a lower frequency. Gate 2 decides.
- Puncturing the code to shorten slots was tried and rejected: 2–26% loss in *room* at 20 dB, depending on
  the waveform.

## Milestones

### M0 Scaffold
- [x] `git init`, `LICENSE` (GPLv3 text), `GPL-3.0-or-later` SPDX headers, README, ignore file
- [x] `site/` shell pages, manifest, service worker, "Ready offline" check
- [x] `node --test` suite, including a check that the cache list matches the files in `site/`
- [x] Create the public `ultrasonic-games` repository and enable Pages
- [x] GitHub Actions: test, then deploy `site/` to Pages (branch deploys only support `/` or `/docs`)

**Done when** the deployed site opens on a phone in airplane mode.

### M1 Audio probe
- [x] Worklet capture and timed playback on one sample counter
- [x] All four audio paths
- [x] Report encoder, `tools/decode-report.mjs`, and round-trip tests
- [x] `ENV` and `LOOP` tests, live spectrum, WAV export
- [x] `LOOP` level search, from −24 dB upwards

> **Gate 1: can phones make and hear the sound?** Run `ENV` once and `LOOP` on every audio path, on each phone, at about half media volume.
> Test **one device at a time**, with the others silent: every phone plays the same sounds. On iPhone and iPad,
> fully close Safari before each run, because audio state can carry over (K1). If the paths give different
> results, run the best one again alone in a fresh session.
> - *Pass:* at least 12 dB SNR across 17.5–19.5 kHz on one path per phone, with a stable loopback delay.
> - *Only lower frequencies work:* move the band down and accept that more people will hear it.
> - *iPhone call speaker only:* test whether two phones 30 cm apart still link; if so, require close play.
> - *iPhones fail on every path:* stop and decide between Android only and an audible band.

### M2 Physical layer
- [x] CRC, convolutional code, Viterbi decoder and interleaver, with fixed test vectors
- [x] Modulator, chirp detector and demodulator for N, R, W and test band T
- [x] `tools/sim-link.mjs`: rebuild the simulation around the production code, seeded and parallel
- [ ] Decoder speed check: under 10% of real time on a phone (about 1% on this laptop; `LINK` results show it)
- [x] `LINK` test with level search

> **Gate 2: which profile?** Run `LINK` both ways at 0.3, 1 and 2 m, in a quiet and a noisy place. One run covers all profiles.
> Start the listening phone first, and restart it for every run. One block is a small sample: a profile that really loses 8%
> still passes one time in four, so repeat close results. Run `ENV` on the listening phone too. Note which phone sent, the distance and both media volumes: the codes do not hold them.
> - *Pass:* under 5% loss at 1 m both ways. Choose the narrowest profile that passes, then the fastest.
> - *Volume:* record the lowest passing level at each distance, and use it to correct the target SNRs.

### M3 Link and session
- [x] Modem worker thread; `LOOP` and `LINK` still run the modem on the main thread
- [x] Slot grid, loopback calibration, transmit scheduling
- [x] Transmit level control, tested in the virtual air with near, far and moving stations
- [x] Lobby, join, arming, countdown, peer loss, result
- [x] Virtual-air test: 2–6 full stations in Node with loss, clock error, delay changes and dropouts
- [x] `NET` test and slot timeline

> **Gate 3: does the network hold?** Run `NET` with 2, 3 and 4 phones, then 6 if available.
> - *Pass:* under 10% loss per peer, and median latency under 1 s with 4 phones.
>
> **Open.** With profile E and 4 phones the mean latency is about 1.2 s by section 6.4's method, above the 1 s of R4 and of this gate. If E proves
> necessary, decide whether to accept that; W and N stay below 1 s but do not survive the echo of a hard floor.

### M4 Falling blocks, solo
Can run alongside M1–M3.
- [x] Rules engine with deterministic replay tests
- [x] Shared style: palette, themes, shapes and generated sound (architecture section 8.6)
- [x] Touch and keyboard controls, single-outline piece renderer
- [x] Solo play
- [ ] Tuning on phones: drag distance, flick speed, drop mistakes, frame rate

### M5 Versus
- [x] Attack totals, junk queue, cancelling, aiming, badges, opponent summaries
- [x] Matches with bots over simulated slots: every player agrees who lost under 20% frame loss
- [x] Practice matches against bots on one phone
- [x] Matches through the real modem, link and session code
- [x] The game keeps its clock when a phone stalls. Solo and practice games may slow down; a real match may not
- [x] Full lobby-to-rematch flow

> **Gate 4: is it fun?** Ten complete matches with 2 and 4 people, with no stuck session.

### M5b Connection details in the game
**Built 2026-12-31**, tested in simulated air and headless Firefox. When a match goes wrong, the person can see what was lost and copy codes, without opening `diag.html`.

*Where it is:* a small "Connection" button in the lobby, in the box that the match's top-left button opens, and on the result. Never on the
board itself. `diag.html` also lists the codes of recent matches, for when the game page has been closed.

*What it shows:*
- For each other player: frames lost **from** them, frames of mine lost **by** them, SNR, and the longest silence.
- The slot plot that `NET` uses, live.
- Own transmit level, events with their hints, codes of the last 10 matches, and "Copy all".
- A switch, off by default, that keeps a thin version of the plot on screen while playing. It takes no touches and covers no control.

*Steps:*
1. [x] Take loss, SNR, underruns and recalibrations out of `NetMeter` into a meter that works for any game; `NET` uses it too and must give the same figures.
   Latency stays in `NET`: a game's frames do not carry the time.
2. [x] The session passes on the heard mask of each `GAME` frame. It already arrives and says who heard this phone in the last cycle, so
   **one phone's code covers both directions**. No change to frames or protocol version.
3. [x] Report code `GAME`, test 5: game ID, match number, length, how it ended, profile, own slot, players, loss both ways per slot in 2% steps, transmit level, lowest SNR,
   longest silence, recalibrations, underruns. `tools/decode-report.mjs` reads it.
4. [x] A match log fed by the station, from the first tap to the end of the session. It records every event, also those the lobby does not show, and how a session
   ended, crashes included. Codes of the last 10 matches stay in this browser's storage and are never sent.
5. [x] The panel and the thin plot. Opening it does not stop a match; Back closes it first. Redrawn at most once a slot.
6. [x] Tests: the meter against simulated loss in one direction only, codes both ways, a crash and a cut-off, storage blocked. The smoke test opens the panel during a match,
   checks that the game goes on and copies a code. Architecture sections 7 and 9 updated first.

> **Done when:** after a match with the sound blocked in one direction for a while, either phone's code alone shows which direction failed and for how long.

### M6 Hardening
- [ ] Calls, screen lock and volume changes mid-match
- [ ] Two groups in one room
- [ ] Airplane-mode match from a cold start on iOS and Android; confirm K6
- [ ] Accessibility, battery and heat over 30 minutes

### M7 More games
- [x] Shared versus rules, display, menu and settings taken out of *Quads* (architecture section 8.1)
- [x] *Trios*: rules, touch and keys, drawing, bots, solo and practice
- [x] Cold audit; its findings fixed
- [ ] Tuning *Trios* on phones: swipe distance, rise speed, wrong swaps, frame rate. Does a swipe that begins in the first column
  trigger the phone's own Back gesture? If so, widen the left margin or put the side column there

- [x] *Updraft*: rules, touch and keys, drawing, bots, solo and practice
- [ ] Tuning *Updraft* on phones: how far a raft rises, time to find a second line, block size, frame rate

Further candidates that suit delayed hazards: bubble shooting, fixed shooter. For each new game:

1. Write its rules as a section of the architecture, with what a clear is worth and how junk enters.
2. Build the folder against the interface: rules, controls, drawing, bot, `index.js`. Add a panel and one line to the menu.
3. If it needs something only another game has, move that to `src/games/shared/` first, and show that the other game still plays the same.
4. Test: random play never breaks the board, whole bot matches end under 20% frame loss, drawing never changes state, the layout fits every screen.

Not shared: gesture recognition. *Trios* and *Updraft* both drag blocks, but along different axes and with different second gestures; their key handling is alike
and could move to `src/games/shared/`.

## Testing

| What | Where |
|---|---|
| Coding, frames, game rules, reports | Node tests on this machine |
| Modem over simulated echo and noise | Node simulator on this machine |
| Slots, sessions, whole matches | Node virtual air on this machine |
| Pages load, no console errors | Headless Firefox on this machine |
| Real speakers, microphones, routing, rooms | **Phones only**: you run diagnostics and send codes |

Passing tests here never closes a gate. Test files are independent, so Node can run them in parallel.

**Reporting a field test:** send the phone model, OS version, **media volume** (the page cannot read it),
distance, place, the site version shown on the page, and each report code, plus any event codes. If a result makes no sense, export a WAV as well.

## Field results

| Date | Phone and OS | Test and conditions | Code | Reading |
|---|---|---|---|---|
| 2026-12-23 | T1 Android phone, Firefox 163, half media volume | `ENV`, site `f0146317` | `1A23-53FT-1ZZ1-QG` | 48 kHz, echo cancellation and noise suppression reported off |
| 2026-12-23 | T1, as above | `LOOP` path 0 | `2A08-CAA8-8AA8-730V-0EZ` | **Pass at −24 dB**, the quietest level tried. 24–30 dB SNR from 17.5 to 19.5 kHz, 21 dB at 20 kHz, delay 60 ms and steady |
| 2026-12-23 | T1, as above | `LOOP` path 3 | `2A30-ZZZZ-ZZZZ-ZZZY-0DK`, `A07` | Not heard at any level, as expected if echo cancellation removes the phone's own sound. Path 3 is not usable here |
| 2026-12-23 | T1 playing, T4 laptop listening about 45 cm away | Live spectrum, watched by eye | none | Tones seen stepping up from below 17.5 kHz to above 19.5 kHz. Transmit level at the time not known; no SNR recorded |
| 2026-12-23 | T1 playing path 0 at half media volume, −24 dB level (to be confirmed), T4 laptop listening, quiet room, distances by eye | Live spectrum, "Strongest" reading: −60 dBFS when silent; −30 at 0.6 m, −35 at 1 m, −38 at just over 2 m | none | Estimated SNR in 2 kHz: 17, 12 and 9 dB. Laptop noise is flat to about 23 kHz |
| 2026-12-24 | T3 iPad, Safari 26 | `ENV` | `1A11-0TZB-1101-H4` | 48 kHz context and microphone; echo cancellation reported off; noise suppression not confirmed off (Safari may simply not report it, and the code cannot tell). Says nothing yet about K1 |
| 2026-12-24 | T3, as above, site `38a61f0a`, half media volume | `LOOP` path 0, twice | `2A08-8BA9-9AA9-740Q-0VR`, `2A08-8A98-A998-740Q-0FS` | **Pass at −24 dB**, the quietest level tried. 24–30 dB SNR from 17.5 to 19.5 kHz, 21 dB at 20 kHz, delay 80 ms and steady |
| 2026-12-24 | T3, as above, site `38a61f0a`, half media volume | `LOOP` path 1 | `2A18-8BA9-9AA9-740Q-0JE` | Pass, same as path 0 |
| 2026-12-24 | T3, as above, site `38a61f0a`, half media volume | `LOOP` path 2 | `2A28-8BA8-AA98-960Q-0CZ` | Pass, 24–30 dB SNR, but 40 ms more delay |
| 2026-12-24 | T3, as above, site `38a61f0a`, half media volume | `LOOP` path 3 | `2A30-ZZZZ-ZZZZ-ZZZY-0DK` | Not heard at any level, as on T1 |
| 2026-12-24 | T3, as above, site `38a61f0a`, half media volume | Events over 3 `ENV` and 5 `LOOP` runs | `A10x5` | Audio was skipped five times; the code does not show when or how much. Watch for it in `LINK` |
| 2026-12-25 | T1 sending, T3 listening, path 0, both at half media volume, 0.3 m apart, microphone ends facing, people talking in the room, site `38a61f0a` | `LINK` R | `3B10-6005-8720-AW` | **Pass at −18 dB**: 0 of 64 lost, SNR 7 dB (worst tenth 5), raw errors 5%, echo 5 ms, processor load 7% |
| 2026-12-25 | T1 sending, T3 listening, path 0, both at half media volume, 0.3 m apart, microphone ends facing, people talking in the room, site `38a61f0a` | `LINK` N | `3B00-4038-BA20-W0` | Pass at −12 dB, just: 3 of 64 lost (the limit), SNR 13 dB (worst tenth 11), raw errors 8%, echo 3 ms, load 6% |
| 2026-12-25 | T1 sending, T3 listening, path 0, both at half media volume, 0.3 m apart, microphone ends facing, people talking in the room, site `38a61f0a` | `LINK` W | `3B20-402B-BA20-ZV` | Pass at −12 dB: 2 of 64 lost, SNR 12 dB (worst tenth 11), raw errors 11%, echo 4 ms, load 5%. It failed at −18 dB, near its 6 dB target, so that target may be too low |
| 2026-12-25 | T1 sending, T3 listening, path 0, both at half media volume, 0.3 m apart, microphone ends facing, people talking in the room, site `38a61f0a` | Events | `A10x2` | Audio skipped twice; not known whether that cost any frames |
| 2026-12-25 | T3 sending, T1 listening, path 0, otherwise as above ("same configuration") | `LINK` N | `3B00-8010-ED03-TA` | **Pass at −24 dB**, the quietest level tried: 1 of 64 lost, SNR 18 dB (worst tenth 16), no raw errors, echo under 1 ms |
| 2026-12-25 | T3 sending, T1 listening, path 0, otherwise as above ("same configuration") | `LINK` R | `3B10-8000-FE01-C4` | **Pass at −24 dB**: 0 of 64 lost, SNR 20 dB (worst tenth 18), no raw errors. About 19 dB stronger than T1 to T3 at the same level, so T1 to T3 is the direction that limits distance |
| 2026-12-25 | T3 sending, T1 listening, path 0, otherwise as above ("same configuration") | `LINK` W | `3B20-8000-DC01-CP` | **Pass at −24 dB**: 0 of 64 lost, SNR 16 dB (worst tenth 14), no raw errors. No events in this run |
| 2026-12-25 | T1 sending, T3 listening, path 0, 1 m apart on a hard table, charging-port ends facing, half media volume assumed, site `38a61f0a` | `LINK` R | `3B10-00GE-DC40-5H` | **Fail at every level.** At 0 dB: 16 of 64 lost, SNR 16 dB, raw errors 14%, echo 8 ms |
| 2026-12-25 | T1 sending, T3 listening, path 0, 1 m apart on a hard table, charging-port ends facing, half media volume assumed, site `38a61f0a` | `LINK` N | `3B00-01MM-CB40-PE` | **Fail at every level.** At 0 dB: 52 of 64 lost, SNR 14 dB, raw errors 20%, echo 8 ms |
| 2026-12-25 | T1 sending, T3 listening, path 0, 1 m apart on a hard table, charging-port ends facing, half media volume assumed, site `38a61f0a` | `LINK` W | `3B20-00SF-BB40-A5` | **Fail at every level.** At 0 dB: 25 of 64 lost, SNR 13 dB, raw errors 15%, echo 8 ms |
| 2026-12-25 | T1 sending, T3 listening, path 0, 1 m apart on a hard table, charging-port ends facing, half media volume assumed, site `38a61f0a` | Events | `A10x2`, `P02x3` | Echo, not weak signal (K3). The simulated room with the direct sound 3 dB below the echo and 0.25 s decay gives similar numbers: N, R, W lose 68, 26, 23%, raw errors 18, 13, 12%, echo 9.5 ms. With the direct sound equal to the echo they lose 2, 0, 0% |
| 2026-12-25 | T1 sending, T3 listening, as in the failed 1 m run but with T3 turned round: its top edge faces T1's charging port | `LINK` R | `3B10-8000-DD00-08` | **Pass at −24 dB**, the quietest level tried: 0 of 64 lost, SNR 16 dB, no raw errors, echo under 1 ms. The same SNR as before with 24 dB less level, so T3's direction caused the failure |
| 2026-12-25 | T1 sending, T3 listening, as in the failed 1 m run but with T3 turned round: its top edge faces T1's charging port | `LINK` N | `3B00-8000-CB01-VM` | **Pass at −24 dB**: 0 of 64 lost, SNR 14 dB, no raw errors |
| 2026-12-25 | T1 sending, T3 listening, as in the failed 1 m run but with T3 turned round: its top edge faces T1's charging port | `LINK` W | `3B20-8000-BB00-8V` | **Pass at −24 dB**: 0 of 64 lost, SNR 13 dB, no raw errors |
| 2026-12-25 | T1 sending, T3 listening, as in the failed 1 m run but with T3 turned round: its top edge faces T1's charging port | Events | `A10` | Audio skipped once, no frames lost |
| 2026-12-25 | T3 sending, T1 listening, same table, 1 m and positions (T3's top edge toward T1, so its speakers point away) | `LINK` R | `3B10-8002-9810-0H` | **Pass at −24 dB**: 0 of 64 lost, SNR 8 dB (worst tenth 6), raw errors 2%, echo 2 ms |
| 2026-12-25 | T3 sending, T1 listening, same table, 1 m and positions (T3's top edge toward T1, so its speakers point away) | `LINK` W | `3B20-8015-8711-5R` | **Pass at −24 dB**: 1 of 64 lost, SNR 6 dB (worst tenth 4), raw errors 5%, echo 2 ms |
| 2026-12-25 | T3 sending, T1 listening, same table, 1 m and positions (T3's top edge toward T1, so its speakers point away) | `LINK` N | `3B00-6002-CB02-YY` | **Pass at −18 dB**: 0 of 64 lost, SNR 14 dB (worst tenth 12), raw errors 2%, echo under 1 ms |
| 2026-12-25 | T3 sending, T1 listening, same table, 1 m and positions (T3's top edge toward T1, so its speakers point away) | `ENV` on T1 | `1A23-53FT-1ZZ2-MP` | As before, but output latency 20 ms instead of 10. No events |
| 2026-12-25 | T1 sending, T3 listening, 1 m, both hand-held upright by one person, screens facing each other, over tile and near a wooden table, partly over carpet | `LINK` R | `3B10-01FP-FE30-7X` | **Fail at every level.** At 0 dB: 47 of 64 lost, SNR 20 dB, raw errors 22%, echo 6 ms |
| 2026-12-25 | T1 sending, T3 listening, 1 m, both hand-held upright by one person, screens facing each other, over tile and near a wooden table, partly over carpet | `LINK` N | `3B00-01ZV-FE22-QX` | **Fail at every level.** At 0 dB: 63 of 64 lost, SNR 20 dB, raw errors 27%, echo 4 ms |
| 2026-12-25 | T1 sending, T3 listening, 1 m, both hand-held upright by one person, screens facing each other, over tile and near a wooden table, partly over carpet | `LINK` W | `3B20-00ED-FD30-JN` | **Fail at every level.** At 0 dB: 14 of 64 lost, SNR 20 dB, raw errors 13%, echo 6 ms. During one W level nearly every frame arrived over carpet and none over tile, so W cannot be compared with N and R here |
| 2026-12-25 | T1 sending, T3 listening, 1 m, both hand-held upright by one person, screens facing each other, over tile and near a wooden table, partly over carpet | Events | `A10x2`, `P02x3` | Echo again (K3): T1's speaker points at the floor. N and R match the simulator with the direct sound about 5 dB below the echo |
| 2026-12-29 | T2 iPhone, Safari 26, private tab, site `35675fc3` | `ENV`, twice | `1A11-0TZB-1101-H4` | Same code as T3: 48 kHz, echo cancellation reported off, noise suppression not reported |
| 2026-12-29 | T2 iPhone, Safari 26, private tab, site `35675fc3`, media volume not stated | `LOOP` path 0 | `2A08-4458-8876-530R-0N1` | **Pass at −24 dB**, the quietest level tried. 24 dB SNR from 17.5 to 18.5 kHz, 21 at 19, 18 at 19.5, 15 at 20 kHz; noise −96 dBFS; delay 60 ms and steady |
| 2026-12-29 | T2 iPhone, Safari 26, private tab, site `35675fc3`, media volume not stated | `LOOP` path 0 | `2A08-779B-BBAA-830V-0RA` | **Pass at −24 dB**. 33 dB SNR from 17.5 to 18.5 kHz, 30 at 19 and 19.5, 24 at 20 kHz; noise −108 dBFS, 12 dB less than in the first run, which explains the better SNR; delay 67 ms and steady |
| 2026-12-29 | T2 iPhone, Safari 26, private tab, site `35675fc3` | Events over 2 `ENV` and 2 `LOOP` runs | `A10x4` | Audio skipped four times, as often as on T3 or more; both `LOOP` delays stayed steady |
| 2026-12-29 | T1 sending, T2 listening, path 0, site `35675fc3`; about 1 m, both hand-held upright, screens facing, over a rug on tile, people talking, some shifting about, T2 at half volume, T1's volume not stated | `LINK` R | `3C10-8024-B700-4G` | **Pass at −24 dB**, the quietest level tried: 2 of 64 lost, SNR 12 dB (worst tenth 4), raw errors 4%, no echo measured |
| 2026-12-29 | T1 sending, T2 listening, path 0, site `35675fc3`; about 1 m, both hand-held upright, screens facing, over a rug on tile, people talking, some shifting about, T2 at half volume, T1's volume not stated | `LINK` E | `3C30-8004-7500-20` | **Pass at −24 dB**: 0 of 64 lost, SNR 5 dB (worst tenth 1), raw errors 4%, no echo measured, load 1%. First real frames with E. One more `A10` over both runs |
| 2026-12-29 | T2 sending, T1 listening, path 0, site `35675fc3`; about 1 m, both hand-held upright, screens facing, over a rug on tile, people talking, some shifting about, T2 at half volume, T1's volume not stated | `LINK` R | `3C10-4002-8610-N5` | **Pass at −12 dB**, after failing at −24 and −18: 0 of 64 lost, SNR 6 dB (worst tenth 2), raw errors 2%, echo 2 ms |
| 2026-12-29 | T2 sending, T1 listening, path 0, site `35675fc3`; about 1 m, both hand-held upright, screens facing, over a rug on tile, people talking, some shifting about, T2 at half volume, T1's volume not stated | `LINK` E | `3C30-4013-7510-35` | **Pass at −12 dB**, after failing at −24 and −18: 1 of 64 lost, SNR 4 dB (worst tenth 0), raw errors 3%, echo 2 ms. No events |
| 2026-12-29 | T2 sending, T1 listening, path 0, site `35675fc3`; about 1 m, both hand-held upright, screens facing, over a rug on tile, people talking, some shifting about, T2 at half volume, T1's volume not stated | Live spectrum on T1, by eye | none | Very little signal, with the trace lying at −120 dB. That is the bottom of the chart, where anything quieter is drawn too |
| 2026-12-31 (reported) | T2 with T1; small room about 3.5 m square with furniture and dense, garage-type carpet, site `35675fc3`; distance not stated | `NET` E, seen from T2 joining | `4A31-20ZZ-ZZZ0-9D01-WB` | T2 lost 0% of T1's frames; latency 0.9 s, 1.3 s at the 95th percentile, one underrun. **T1, hosting, lost about 22% of T2's frames** (read from its screen, no code), so this run fails Gate 3 |
| 2026-12-31 (reported) | T2 hosting, the other device presumably T1; small room about 3.5 m square with furniture and dense, garage-type carpet, site `35675fc3`; distance not stated | `NET` E, seen from T2 | `4A30-2Z0Z-ZZZ0-9C01-6J` | 0% lost, 25 dB SNR, latency 0.9 s, 1.2 s at the 95th percentile, one underrun |
| 2026-12-31 (reported) | T1 joining, a separate run; small room about 3.5 m square with furniture and dense, garage-type carpet, site `35675fc3`; distance not stated | `NET` E, seen from T1 | `4A31-20ZZ-ZZZ0-AD00-4Y` | 0% lost, latency 1.0 s, 1.3 s at the 95th percentile. The code rounds to 0.1 s, so it does not show which side of the 1 s limit this is |
| 2026-12-31 (reported) | T1 hosting, a separate run; small room about 3.5 m square with furniture and dense, garage-type carpet, site `35675fc3`; distance not stated | `NET` E, seen from T1 | `4A30-2Z0Z-ZZZ0-AD00-Z1` | As above |
| 2026-12-31 (reported) | T2 hosting; small room about 3.5 m square with furniture and dense, garage-type carpet, site `35675fc3`; distance not stated | A few real matches | none | **First real matches over sound.** "Worked great, no obvious issues" |

## Worklog

Newest first. Each entry records what changed, what was verified and how, and what was learned.

### 2026-12-31: *Updraft*
- The user asked for a generic block-launching game and for fan-made versions to work from. The three found on GitHub (`kcgidw/graviton-game`, `kcgidw/graviton`,
  `krieknini-hue/Meteos-Game-engine-and-physics-test`) have no licence, so nothing may be copied into a GPL project. The last also contains data taken from
  a commercial game's ROM. **No code, numbers or art come from any of them**; only their file lists and readmes were looked at.
- Rules, flight and numbers are our own. A line gives energy, which weight turns into height, so one formula covers every raft.
- Tuned with bots only: a solo game lasts about 3 to 4 minutes, a match 1 to 3.
- First try by the user, as a single page made from the same modules: getting over the top was too hard. A line now gives 75 instead of 46, further lines more, and rafts
  sink slower. At the user's wish the top block of a column can be flicked up at a raft. An attack takes more blocks, as flights got bigger.
- Then the user asked for an easier beginning that still gets harder. Before, only the pace followed the level. Now kinds of block and lift do too, and the pace starts slower.
  Measured with a simulated beginner (slow, often wrong, no lines in flight): a solo game went from 164 to 279 s, with 50 to 55 s on each early level and 26 on the seventh.
  Stronger early lines had made matches short and luck count for more, so an attack takes ten blocks and matches begin slower: two easy players last about 136 s.
- That was a little too easy, so half of it was taken back: 25% more lift at level 1, a faster start, 50 blocks a level. The simulated beginner lasts about 220 s.
  An attack takes twelve blocks. Over 150 matches the hard computer beats the easy one about 7 times in 10.

### 2026-12-31: Connection details in the game
- Built M5b as planned, after a mockup the user approved: connection panel, thin plot, report code `GAME`, codes of the last 10 matches also on `diag.html`.
- `NetMeter` and the games share `LinkMeter`; the existing `NET` tests pass unchanged.
- With real modem sound in simulated air, one direction was silenced for 2 s: both phones' codes name the same direction and about the same loss and silence.
- In headless Firefox the panel opens during a three-phone match, the game goes on, Back closes only the panel, and the thin plot covers nothing.
- The plot marks a missed frame up to a cycle late, and with three or more players it does not say who missed it; the table does.
- **Not yet tried on real phones.** To do: copying on the iPhone, and the smaller board there with the thin plot on.

### 2026-12-31: `NET` and first real matches on phones
- T1 and T2 play real matches over sound with no obvious trouble. All four `NET` codes show 0% loss (under 2%) of what that phone listened to, and about 0.9 to 1.0 s latency.
- One run lost about 22% from T2 to T1, none the other way. T2 was the weaker sender in `LINK` too. The cause of this run's loss is not known.
- A code shows only what its own phone failed to hear, so that loss is in none of the codes. M5b reports both directions.

### 2026-12-29: the iPhone passes Gate 1
- T2 hears itself on path 0 at −24 dB with 18 dB SNR or more across 17.5–19.5 kHz in both runs. The band falls off only gently above 19 kHz, so K2 does not
  show here.
- **K1 stays open.** `LOOP` cannot tell the call speaker from the loudspeaker, because the microphone is so close to both, and T2
  runs Safari 26 while K1 was reported on iOS 27.
- T2 used a private tab, which may lose the offline copy when it closes. Do the airplane-mode check in a normal tab.
- **First real frames with E:** T1 to T2 passes at −24 dB with E (0 of 64 lost at 5 dB SNR) and R (2 of 64 at 12 dB). Neither run
  measured any echo, so this does not yet show that E copes with it.
- **T2 is the quiet sender.** T2 to T1 passes with E and R, but needs −12 dB, 12 dB more than T1 to T2, and arrives with only 4 to 6 dB SNR.
  T3 to T1 passed with R at −24 dB with 8 dB SNR at 1 m. T2 was at half volume, so a low setting is unlikely, unless iOS keeps a separate
  volume while the microphone is open. That leaves the call speaker (K1), a weaker loudspeaker, or its direction.
- Both directions had the same distance and pose, so the 12 dB lies in the devices or their volume settings, not in the placement. The changing
  direction and position may explain why the worst tenth of frames is 4 to 8 dB below the median.
- **Hand-held at 1 m works over a rug**, with people talking, both ways with E and R. T1 and T3 failed in this pose over bare tile, with N, R and W
  and the earlier receiver. Bare tile with E is still untested.
- **Next:** T2 to T1 again at a known distance and volume, with T2's charging port toward T1 and then its top; then E and R hand-held over the hard floor.

### 2026-12-26: link, session, `NET` and matches over sound
**Nothing of this has run on a real device.** All numbers below come from simulated air or headless Firefox, so Gate 3 stays open.
- **Built:** a modem worker with link and session, transmit level control, the lobby, matches of *Quads* and *Trios* over sound, and `NET`.
- **In a real browser** (`tools/smoke.mjs`, parts `friends` and `net`): three windows with real worker, worklet and modem meet by sound, play, agree who
  won, play again, leave, and open a new session. `NET` runs its minute between two windows; both codes decode, with 0% loss.
- **Whole matches in simulated air:** 144 of 144 trials with E (2, 3, 4 and 6 players in *room*, *table* and *tile*) and 24 of 24 with N in *room* ended in
  a result that all agree on. N cannot join in *tile*.
- **Two receiver faults looked like echo.** A quiet phone right after a loud one was missed, because the loud one's last tones beat its preamble, or
  because their echo made it look too little like a chirp. With both fixed, loss with E and 4 players falls from 1.9% to 0.1% in *tile* and from 1.6% to 0.6% in *table*; in
  the worst pair of any run from 50% to 12% in *tile*. No frame was lost to collisions or timing. The receiver changed, so repeat `LINK` before comparing.
- **Starting:** countdown 2, 1 instead of 3, 2, 1; no idle cycles after a match; arming in one cycle. From the last Ready to the start with E: 14.7 → 10.1 s with 2
  players, 14.8 → 10.2 s with 4 (medians of 24). The price is more late starts (`G01`): none at no loss, 9 of 96 phones with 4 players at 20% loss, at most 0.8 s late. It was none before.
- **Skipped audio:** 10 ms or more makes a phone unsure at once; both hear each other again after 3 to 4 cycles, not the 1 to 2 hoped for. A stall
  that nobody notices takes about 5, at most 5.9 with 2 players, where it sometimes took over 8 and ended in `L03`.
- **A host that stalls unnoticed** used to stay lost if it was off by whole slots, or if its frames covered everyone else's. The rules on who moves (architecture
  6.1) now bring it back in all 240 runs made with the worst stall lengths; 6 of them show a passing `L03`, 5 of these with N and 3 players.
- **Away while arming:** the host names the running match's cycle, since `GAME` frames alone fit several starts. None of about 1150 simulated returns began at a wrong time.
- **Joining** at once takes with E 5 s for one phone, 14 s for three and 23 s for five (medians), at worst 41 s. Fewer beacons while several wait saves a cycle or two; more
  would need another frame format.
- **Offsets:** guests' frames reach the host about 230 samples after its slots begin. That is sound travelling a metre there and back (280), less what following the grid
  takes off, and the same without any room. With echo offsets stay below 500 of the 1024 samples that the search allows, so it is harmless.
- Clipping by a phone's own sound is no longer reported in a session. Leaving shows the menu at once and says goodbye in the background, at most 5 s; until then a new session cannot be opened.
- **Cold audit, its findings fixed:** `NET` left out the airtime, so it showed 0.93 s where 4 phones with E really had 1.35 s, and would have passed Gate 3 wrongly; it now agrees with
  the simulated delivery time to about 0.1 s. A phone that turned deaf declared itself the winner, and a deaf host ended everyone's match. A second host missed a group nearby in 7 of
  16 tries, now in none of 16. A standstill was timed with a clock that may stop while a phone sleeps. A crash of the modem worker was not shown in a game.
- **Latency with E, as `NET` now measures it in simulated air:** 2 phones about 1.0 s, 4 phones about 1.35 s (audio delays of 80 to 280 ms), so R4 is at its limit with two and missed with four.
- **Trios over sound** also plays to an agreed result in headless Firefox.
- **Known and left:** a host cannot tell a running match nearby; whether Safari passes audio between worklet and worker without the page's thread is unknown; field results will be worse than
  the simulated loss, since `sim-net` gives every pair the same gain and has no automatic gain control.
- **Next:** `ENV` and `LOOP` on T2, `LINK` with E hand-held over the hard floor (Gate 2), then `NET` with 2 to 4 devices (Gate 3).

### 2026-12-25: profile E and an echo-aware receiver
- **Receiver:** a tone still ringing from the symbol before now counts as expected echo. In simulated rooms fitted to the
  field tests (*table*, *tile* in `tools/channel.mjs`) R's loss falls from 28% to about 6%, and from 93% to about 48% with the phone moving.
- **Profile E:** one tone at a time, 32 tones in two alternating sets, 10.7 ms symbols, W's band. Loss in the same rooms is 0–1%, and
  4% in the harshest. It needs no more level than R. Price: 373 ms slots, so by section 6.4's method about 0.8 s mean latency
  with 2 players and 1.2 s with 4.
- Two to eight tones at once gave 210–280 ms slots with as little echo loss, but needed up to 12 dB more level and may make
  audible difference tones. Kept in reserve if E is too slow.
- An existing test caught the first receiver failing W on one strong reflection; the `UNEXPLAINED` floor cures that. R now loses about a
  third of frames, instead of none, when a reflection 9 ms late is stronger than the direct sound. E loses none.
- `LINK` codes are now `3C…`: the receiver changed, so results do not compare with `3B…`. Both devices need the same site version.
- **None of this has been tried on real devices.** Next: `LINK` with E and R, hand-held over the hard floor.

### 2026-12-25: first field tests between devices
- T3 passes Gate 1. T1 and T3 link both ways at 0.3 m, and at 1 m flat on a table with T3's top edge toward T1.
- Direction decides everything: the same 1 m run failed at 0 dB and passed at −24 dB after T3 was turned round.
- Hand-held over a hard floor, every profile fails at 0 dB with 20 dB SNR. The cause is echo, so more volume does not help.
  Over carpet frames got through. The simulator agrees when the direct sound is 3 to 5 dB below the echo.
- Next: make the modem cope with that echo, before building M3 on it.

### 2026-12-23: *Trios*, and what games share
- The user asked for a second game and whether the parts games share were planned. They were only in part: M7 claimed a game needs just a folder,
  while aiming, badges, warnings, opponents and touch input sat inside *Quads*. They are now shared (architecture section 8.1). Six bot
  matches of *Quads* played out exactly as in the released version.
- *Trios* is played by touching the block itself, not by moving a frame. Its blocks are shapes without marks, as the user did not want marks in *Quads*.
- Tuned with bots: matches last about half a minute between two hard ones and up to 5 minutes otherwise. At first a solo game never ended, because every clear stopped the rise. Pauses now shrink with the level.
- The margin against a shaky finger was only 5 pixels; a test found it. It is now about 9.
- A cold audit found that a block wiggled in the air stopped the match for ever, that any clear during a chain counted as a link, that a raise
  pressed during a clear was lost, and that taps failed when the thumb rolled 10 pixels. All fixed, with a test for each. It also found rules that
  no test covered; they now have tests. It confirmed that *Quads* is unchanged.
- Not tested on any phone yet.

### 2026-12-23: Piece colours instead of marks
- At the user's request, pieces no longer carry a dot, bar or ring. Each has its own colour instead, in light and dark.
  The interface keeps its four accents. Every piece colour has at least 3:1 contrast with the background.
- `run-tests` could hang on a busy computer, as its fake device took a 200 ms pause for lost audio. It now allows 5 s.

### 2026-12-23: Quads audit and fixes
- A cold-start auditor ran 420 matches without a crash, hang or lost attack, but found faults in touch input and badges. Fixed:
  - A flick begun as a piece locked by itself dropped the next piece. So did drops made during the countdown.
  - A flick after resting the finger did nothing. "Play again" could be pressed by a tap meant for the game.
  - Badges of players already out kept growing with each frame, against section 6.3. They are now fixed at the loss.
  - A badge vanished when the loser left. Constant attacks on one player could hide an attack on another. Junk could skip its second warning.
  - Smaller: ties, two fingers dragging, aim lost after a short dropout, sound left running, history entries added without a tap.
- **The tests were weak:** 33 of the auditor's 45 deliberate faults went unnoticed. With new tests, all those that still apply to the code are caught.
  `tools/smoke.mjs --only play` now drives the real play screen.
- **Open:** Chrome and Safari have not run the game, and gesture limits are guesses until tried by hand.

### 2026-12-23: Quads, alone and against bots
- Built the rules, bots, practice match, renderer, controls, sounds and menu. Rules come from the Hard Drop wiki's
  [Tetris 99 page](https://harddrop.com/wiki/Tetris_99). A [second table](https://github.com/tsunamishadow/bonusheroes/blob/master/tetris99.md)
  agrees on combos, once one allows for its counting clears instead of combos.
- **Changed to fit 2–6 players:** badges give 25% each (99 players need 2, 6, 14 and 30), and the speed-up starts at half the players or 90 s
  (there, at 50 of 99). The chance that the gap moves is a guess, as the source says only that it rarely does.
- **Contract change:** attacks were to go to everyone, divided. They are now aimed. The 24 bits had room for only one total, so each frame
  names one opponent and carries the total for that one. Rows cleared left the state to make room, and the total became mod 128.
- **Contract fault fixed:** an increase above 40 was to be ignored for good, so a player who missed enough frames would have
  ignored that opponent's attacks until the count wrapped. A second frame now confirms it.
- Verified: rule tests, repeatable replays, whole matches with 2–6 bots at 20% loss, headless Firefox by keys and touch.
  Bot matches last about 2.5–5 minutes. **Nobody has played it on a phone.**

### 2026-12-23: M2 audit and fixes
A cold-start auditor found no false passes, but found failure codes that were wrong. All reproduced, fixed, and now tested:
- The receiver timed itself on the first arrival, so one stronger reflection lost up to 100% of frames. It now tries the
  strongest arrival, then the first. The simulator had no such room; *bounce* was added.
- Skipped audio over 50 ms, or a sender stopped or restarted, was reported as a failed link. The listener now finds the sender
  again, and a search that was cut short gives a message and no code.
- N could get no report at all when it was the weakest. It now gets one.
- Noise inside the band was reported as echo. It is now measured in the silence after each block. A whistle beside the band
  no longer lowers W's SNR.
- New `LINK` code format `B`: marks levels that were not measured, and SNRs go down to −10 dB. Format `A` still decodes.
- W's target SNR is now 6 dB: the same signal as R's 8 dB, counted over a wider band.

**Codes made with site version `1727557f` (format `A`):** passes stand, though the level may be too high if listening began late.
Discard failures below 0 dB. Treat failures at 0 dB as unproven.

Known limits: SNR reads low above about 20 dB; noise suppression that mutes silence can raise it by about 10 dB; an uneven
response shifts the frequency offset, for N by up to 16 Hz; rooms like *hard* defeat every profile.

### 2026-12-23: M2 modem and `LINK`
- Built `site/src/phy/`, `site/src/link/frame.js`, the `LINK` sender and listener, `tools/channel.mjs` and `tools/sim-link.mjs`.
  Started before Gate 1 closed, because an iPhone problem would more likely change the band or audio path than this code.
- Contract gaps found and filled: the preamble had no ramps and would have clicked; the listener had no way to learn
  the level, profile or schedule (now in every frame, section 9.3); SNR and delay spread were not defined precisely.
  `LINK` codes now carry both phones' audio paths. None had been issued, so the format version is unchanged.
- SNR is measured beside the band. Measured inside it, echo would have capped it, and level control would then
  have raised the volume to no purpose.
- Verified: coding matches vectors from a separate Python implementation and published CRC values; loss is close to the first
  model's; measured SNR is within about 1 dB up to 10 dB in *near* and *room*; the listener follows a sender through
  200 ppm clock error, echo, skipped audio and early stops; 32 s of pure noise gives no false sender; headless Firefox
  sends, and decodes a run played to its microphone. **No real phone has run it.**
- Path 3 hearing nothing in `LOOP` no longer raises `A07` or asks for more volume.

### 2026-12-23: First distance readings
- Reading the live spectrum is not the same as reading SNR. "Strongest" shows one narrow slice, and in a calibration run
  with white noise it sat about 13 dB below the noise in the whole 2 kHz band. The visible 22–30 dB gaps are therefore
  about 9–17 dB of SNR.
- If the level was −24 dB, reaching profile N's 14 dB target at 2 m needs about 5 dB more, out of 24 dB available.
- The level fell more slowly with distance than open air predicts, which suggests room echo. These are eye readings of
  steady tones, so they do not show how well data survives that echo. `LINK` will.

### 2026-12-23: First field result
- T1 in Firefox meets the Gate 1 criterion on path 0. Gate 1 stays open for T2, T3 and Chrome on T1.
- This shows the phone hearing itself from a few centimetres. The laptop's live spectrum
  also showed the tones at about 45 cm, the first sign of a link between two devices. How strong it was, and at which
  transmit level, was not recorded.
- The 60 ms loopback delay is below the 100 ms assumed for the latency table.
- To fix after this round of tests, so that all devices run the same version: on path 3 the page advises raising
  the volume and logs `A07`, although hearing nothing is the expected result there.

### 2026-12-23: Audit and fixes
- A reviewer with no part in the work audited the commit. Verdict: not ready, with one blocker.
- **Blocker, fixed:** `LOOP` compared tones only with the noise before the test. Noise suppression, or a room
  that got louder, could therefore turn a failure into a clean-looking pass, overstated by up to 30 dB.
- Also fixed: a single knock ended the level search; a delay shift after the first chirps went unseen; each
  audio path now settles for 1 s; Safari 15 and older would never have received site updates.
- Added instructions to test one device at a time and to record media volume and site version.
- Checked by rerunning the reviewer's experiments (readings now within about 3 dB of the truth in the cases that
  failed), and by confirming that the new analysis tests fail against the old code.
- Known limit: a phone cannot tell its own chirps from another phone's. Only testing one at a time avoids this.

### 2026-12-23: M0 and M1 built
- Built by three implementers in parallel (site shell, audio, report codes), then an integrator who wrote the
  diagnostics page and `tools/smoke.mjs`.
- The smoke test drives headless Firefox. In place of a room, it feeds the page its own output, delayed 150 ms,
  weakened and with noise added. The level search stopped at −18 dB as expected. **No real speaker or
  microphone has been used.**
- Integration fixed iOS start-up and several possible hangs in the audio engine, and a crash on Safari before 15.4.
- SNR in report codes now rounds down. Ordinary rounding let a failing 10.5 dB read as the 12 dB pass mark.
- Firefox on the test machine did not report a microphone rate, so expect `Z` in that `ENV` field.

### 2026-12-23: Transmit level control
- Added automatic level control to the contract. Before this, every phone would have sent at one fixed,
  loud level. The target SNRs come from the simulation plus about 5 dB of margin and need field data.

### 2026-12-23: Name and audience
- Named game 1 *Quads*, replacing the proposed *Quoin*.
- Recorded that this is a personal project for friends, and scaled back the newer-iPhone check to match.

### 2026-12-23: Built-in audio only
- Recorded the assumption that all devices use built-in microphones and speakers, and dropped headphone
  handling and testing.
- Reworded K1. It concerns the iPhone's own call speaker, not an accessory, so it still applies.

### 2026-12-23: Decisions recorded
- Recorded decisions D1–D5 and the test devices. Added the style rules and the supported-device list.
- Checked Firefox's source, since Firefox on Android is the main device. Changed the audio start-up rule
  to try the device's own rate first, which avoids a since-fixed fault in older Firefox versions.
- Noted that our test devices cannot clear the iOS 27 routing risk.

### 2026-12-23: Design
- Wrote the architecture and this plan. No site code exists yet.
- Read ggwave's source for its real timing, WebKit bug reports for iOS audio, and Chromium's source for
  Android microphone presets.
- Simulated candidate waveforms. This replaced the first idea, four simultaneous tones, with a single tone.
- Found that iPhone audio routing (K1) is the largest risk, so real-phone audio tests come before the modem.
- This machine has Node 26 and Firefox but no microphone test setup, so nothing acoustic was tested.
