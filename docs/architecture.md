# Architecture

This document is the contract for the site: what each part does, and the exact formats they share.
Plans, open questions, measurements and history are in [implementation-plan.md](implementation-plan.md).

**Protocol version: 1 (draft).** "Must" marks a requirement. Values marked † are provisional until
the field-test gate named in the plan confirms them.

## 1. Goals and constraints

| # | Requirement |
|---|---|
| R1 | Real-time versus play for 2–4 players on phones in the same place; up to 6 if the channel allows |
| R2 | Devices communicate only by near-ultrasonic sound: no server, WebRTC, Bluetooth or hotspot |
| R3 | Works in airplane mode once each phone has loaded the site |
| R4 | Typical event latency (one player's action to its effect on another phone) under about 1 s |
| R5 | Highest practical frequency and narrowest practical bandwidth |
| R6 | Static files on GitHub Pages, no backend, no runtime dependencies |
| R7 | A diagnostics page reports faults as short codes that a person can write down |
| R8 | Licensed under GPLv3 or later (`GPL-3.0-or-later`) |
| R9 | Original names, art and sound throughout, in one minimal geometric style |
| R10 | Transmit at the lowest volume that gives a reliable link, never at maximum by default |

**Audience:** a personal project for friends. It is not monetized, and large numbers of outside users are
not expected.

**Non-goals:** play over distance, cheat resistance, private communication (anyone nearby can hear
and forge frames), spectators, and accounts.

**Supported devices**

| Device | Browser | Role |
|---|---|---|
| Android phone | Firefox, Chrome | Primary |
| iPhone, iPad | Safari; other iOS browsers normally share its engine | Primary |
| Laptop | Firefox, Chrome | Playable with a keyboard; also used for diagnostics |

**Assumption:** every device uses its built-in microphone and speakers, with nothing plugged in or paired.
External audio is out of scope: the app does not detect it specifically or adapt to it.

**Platform limits that shape the design**

- Microphone access and service workers need HTTPS, which GitHub Pages provides.
- GitHub Pages cannot set COOP/COEP headers, so `SharedArrayBuffer` is unavailable and must not be used.
- A page cannot read or set the media volume, and has little control over which built-in speaker is used. Phones
  have two: the loudspeaker, and the quieter call speaker above the screen.
- Audio needs a user tap to start, and stops when the page is hidden or the phone locks.
- Phone speakers and microphones fall off steeply near 20 kHz.

## 2. System overview

Each phone runs its own complete game. A shared seed gives everyone the same random sequence, and
phones exchange only small, repeated state summaries. There is no lockstep and no shared simulation.

```
 main thread                      modem worker                  audio worklet
┌───────────────────────┐      ┌──────────────────────┐      ┌─────────────────┐
│ UI shell, lobby       │      │ session (lobby/match)│      │ mic capture     │◄─ mic
│ game host ── game     │◄────►│ link (TDMA, frames)  │◄────►│ timed playback  │─► speaker
│ renderer, touch, sfx  │ msgs │ phy (modulate/decode)│ PCM  │ sample clock    │
└───────────────────────┘      └──────────────────────┘      └─────────────────┘
```

| Layer | Responsibility | Must not know about |
|---|---|---|
| `audio` | Permission, routing, capture, sample-accurate playback | Frames, games |
| `phy` | Frame bytes to samples and back; signal measurements | Slots, sessions |
| `link` | Slot timing, transmit schedule, loopback calibration | Games |
| `session` | Join, roster, match start and end, peer loss | Game rules |
| `game` | Rules, rendering, 24-bit network state | Audio, slots |
| `diag` | Tests, event codes, reports | Nothing; it may inspect every layer |

The worklet and the worker talk directly through a message port, so a busy main thread never delays the modem. If the
port cannot be passed on, the main thread relays. The game answers the worker's request for its state before each
transmission; if the answer is late, the last state is sent again.

`phy`, `link`, `session` and game rules must be pure JavaScript with no DOM or Web Audio use, so they
run unchanged in Node. Clocks, randomness and I/O are passed in.

## 3. Site

```
site/
  index.html          game picker, lobby, match
  diag.html           diagnostics
  sw.js               offline cache
  manifest.webmanifest
  src/{audio,phy,link,session,diag,ui,shared}/
  src/games/<name>/   one folder per game
tests/                Node tests
tools/                simulator, report decoder
docs/
```

- Plain ES modules, with no build step. Development tools may use only Node's standard library.
- All URLs must be relative, because project sites are served from `/<repository>/`.
- The service worker precaches every site file under one version and serves cache-first. An update
  takes effect as a whole on the next launch, never during a session.
- The UI must show "Ready offline" only after the complete cache is verified.
- Microphone audio is processed on the device and never uploaded. Raw audio is saved only when the
  user explicitly exports a recording from diagnostics.

## 4. Audio layer

- The modem runs at 48 000 Hz. The app opens one `AudioContext` at the device's default rate. Only if that
  is not 48 000 does it reopen the context requesting 48 000. If the rate is still wrong, or the
  microphone cannot connect, that is error `A03`. This order avoids a fault in
  Firefox versions before 148, which cannot connect a microphone to a context running at a different rate.
- One worklet node has both the microphone input and speaker output, so capture and playback share
  one sample counter. All modem timing uses that counter, never wall-clock time.
- Capture requests `echoCancellation`, `noiseSuppression` and `autoGainControl` off, then reads back
  the settings. Echo cancellation treats the modem's own band as something to remove.
- Capture reads channel 0 only.
- The routing method is a selectable **audio path**. Diagnostics can test each one:

| Path | Method |
|---|---|
| 0 | Processing off, default routing |
| 1 | As 0, with `navigator.audioSession.type = "play-and-record"` set first |
| 2 | As 0, with output through a media element and `setSinkId`, where supported |
| 3 | Echo cancellation on (comparison and last resort) |

Paths 1 and 2 depend on optional browser features. The app must hide a path the browser does not
support, and path 0 must work without either feature.

- Game sound must be low-passed at 12 kHz. The summed output must never clip: modem peak is at most
  0.7 of full scale and game sound at most 0.25.
- The app holds a screen wake lock during a session, where supported.
- The intended output is the built-in loudspeaker. If the loopback check cannot hear it, that is `A07`.

### 4.1 Transmit level

Loudness is the phone's media volume multiplied by the app's own **transmit level**. A page can neither
read nor set the media volume, so the app asks for a moderate setting (about half) and controls the level.

- Levels run from 0 dB (the 0.7 peak limit) down to −30 dB in 3 dB steps.
- What matters is how well **other phones** hear a player, so the level follows their reports, not the
  player's own microphone. The aim is the lowest level at which the weakest listener reaches the target SNR.

| Profile | Target SNR at the weakest listener † |
|---|---|
| N | 14 dB |
| R | 8 dB |
| W | 6 dB (the same signal as 8 dB in 2 kHz: its band is wider) |
| E | 6 dB |

- **Before anyone has reported:** `BEACON`, `JOIN` and `GRANT` cycle through −18, −12, −6 and 0 dB, so
  distant phones are reached without staying loud.
- **In the lobby:** `MEMBER` frames report the SNR of one other player at a time. Each phone goes up 3 dB
  if its weakest listener is below target, and down 3 dB if that listener is more than 6 dB above it. The
  host adjusts too, and sends `BEACON` at its adjusted level at least every second time.
- **In a match:** the level never goes down. It goes up 3 dB when the same player's heard mask omits this
  phone for two cycles in a row.
- **At 0 dB and still below target:** the app asks the player to move closer, then to raise the media
  volume one step (`P03`). Echo causes some losses that more volume cannot fix, so distance comes first.
- Game sound has its own volume setting, unaffected by the transmit level.

## 5. Physical layer

### 5.1 Waveform

Data uses non-coherent M-ary FSK with **one tone at a time**. The constant envelope uses all the
available peak level and avoids the audible difference tones that simultaneous tones create in small
speakers. Not relying on phase keeps it tolerant of hand movement.

A frame is a preamble, then data symbols, then a silent guard. All lengths are samples at 48 kHz.

| Profile | Band (kHz) | Tones | Spacing | Symbol | Symbols | Slot (samples) | Slot (ms) |
|---|---|---|---|---|---|---|---|
| **N** narrow | 17.5–19.5 | 8 | 250 Hz | 192 | 42 | 10 112 | 210.7 |
| **R** robust | 17.5–19.5 | 16 | 125 Hz | 384 | 31 | 13 952 | 290.7 |
| **W** wide | 16.5–19.5 | 16 | 187.5 Hz | 256 | 31 | 9 984 | 208.0 |
| **E** echo † | 16.5–19.5 | 2 sets of 16 | 93.75 Hz | 512 | 31 | 17 920 | 373.3 |

- Tone `k` is at `bandLow + (k + 0.5) × spacing`.
- E's symbols take turns with two sets of tones, even `k` for even symbols and odd `k` for odd ones, so that the
  echo of one symbol is not taken for the next.
- The preamble is 1024 samples: a constant-amplitude linear chirp rising across the profile's band.
- The guard is 1024 samples (21.3 ms). It absorbs reverberation, propagation and timing error.
- The preamble and each symbol have 32-sample raised-cosine ramps at both ends, so that they do not click.
- Everyone in a session must use the same profile. The host chooses it (E by default †). A joining phone searches for every
  profile and takes that of the `BEACON` it reads.
- **Test band T** moves a profile down so its band starts at 6 kHz. It is audible, and only
  diagnostics uses it, to separate modem faults from hardware that cannot pass high frequencies.

### 5.2 Coding

Applied in this order; every field is sent most significant bit first.

1. **Frame:** 7 bytes, as in section 6.2, including a CRC.
2. **Convolutional code:** rate 1/2, constraint length 7, generators 171 and 133 (octal, newest bit in
   the most significant position, 171 output first). Six zero tail bits give 124 coded bits.
3. **Padding:** zeros up to a whole number of symbols, for `n` bits in total (N: 126; R and W: 124).
4. **Interleaving:** coded bit `i` goes to position `(37 × i) mod n`.
5. **Mapping:** each group of 3 bits (N) or 4 bits (R, W, E) is the tone index in natural binary. In E, choice `c` in
   symbol `s` is tone `2c + (s mod 2)`.

The receiver finds the chirp by matched filter. Only places at least 75% as chirp-like as the best one count, because the last tones
of a louder phone's frame just before can be stronger than a chirp. It receives from the strongest arrival, and if that fails the CRC, from
the first arrival at least half as strong. It measures energy at each tone, allows for the noise and for echo lingering from
the symbol before, and runs a soft-decision Viterbi decoder. A frame is accepted only if its CRC passes.

### 5.3 Measurements

For every decode attempt the PHY reports the arrival sample, SNR, frequency offset, corrected-bit
ratio, delay spread, and result (ok, or CRC failure).

- **SNR** is tone power over noise, with the noise counted across the profile's band. The noise is measured while
  the data plays, 500–1000 Hz outside both edges of the band, so echo does not count as noise and more volume
  always raises the SNR. Where noise inside the band can be measured in silence, the louder of the two counts. Above about 20 dB it reads low, because the tones spill slightly past the band.
- **Delay spread** is the energy arriving during the guard over the average power during the data: the mean
  delay of the echoes. It cannot exceed the guard, 21 ms.

## 6. Link layer

### 6.1 Slots

Only one phone transmits at a time (TDMA). A phone cannot reliably hear others over its own speaker,
and fixed turns give a predictable delay with no collisions in a match.

- A **cycle** is a run of slots. The lobby always has 6. A match has one per player on the roster, in
  ascending player order.
- A player's ID is their lobby slot (0–5) and never changes during a session. The host is player 0.
- The host's preamble arrival defines the slot grid. If the host is silent, phones follow the
  lowest-numbered player they can hear.
- Every phone transmits in each of its slots, including after losing, so peers can track timing.

**Loopback calibration.** A phone hears its own preamble. The difference between its scheduled and
heard sample positions is its loopback delay `D`. To be heard at input sample `x`, it plays at output
sample `x − D`. `D` is measured with three chirps when audio starts and checked on every transmission.

- Transmissions must start within ±4 ms of the grid. A phone that would miss this skips the slot (`L06`).
- If `D` changes by more than 4 ms, the phone recalibrates before its next transmission (`A08`). Its own frame, heard and
  read in full, is enough for that; otherwise it plays the three chirps again.
- Calibration uses the profile's own chirp at uneven intervals, so that another phone's frames cannot be taken for it. It starts at
  −18 dB and gets louder if needed. Not heard at 0 dB: `A07`, and the phone cannot play.
- Payloads are read as late as possible: 60 ms before playback, and up to 150 ms on a phone that has been late.
- Receivers search ±21 ms around each expected slot, or continuously when they have no grid. After three expected frames in a
  row fail, they also search continuously.
- **Unsure of the grid:** after its audio was suspended or 10 ms or more of it were skipped, a phone must not transmit until it has
  heard a frame of its session. Any player's frame then restores the grid, for the host too: sender and cycle number tell
  the slot. An unsure host that has heard nobody for 8 cycles, or is alone, goes on with its own grid. 24 slots unsure is `L05`.
- **Two grids:** a skip that nobody noticed can make two phones talk at the same time, deaf to each other. So a phone leaves out one payload
  to listen: after 2 overdue frames if it follows another phone's grid, after 5 if it leads, and again after 4 more payloads.
- **Off the grid:** when a phone hears a player between its slots, or in a wrong one, the one of the two that hears nobody else has to move, never both:
  - It moves at once to a player it follows, unless that player's heard mask names nobody else while this phone has heard a third player in the last 4 cycles.
  - It moves to any player whose heard mask names a third once it has itself heard nobody in place for 2 cycles.
  - If both are alone, it waits 4 cycles for a player with a lower number and 8 for one with a higher number.
- **Own frames unheard:** after 4 in a row, the calibration chirps replace payloads until they are heard, ever louder.

### 6.2 Frame format

| Bits | Field | Meaning |
|---|---|---|
| 3 | `type` | See below |
| 3 | `sender` | Player ID 0–5 |
| 2 | `cycle` | Cycle number mod 4 |
| 32 | `body` | Depends on type |
| 16 | `crc` | CRC-16, polynomial 0x1021, no reflection, no final XOR, over the first 40 bits |

The CRC's initial value is the session ID, so frames from another group fail the check without
spending airtime on an address. `BEACON` and `DIAG` use 0xFFFF so that anyone can read them. Session ID 0xFFFF is
not allowed.

| Type | Name | Body (bits) |
|---|---|---|
| 0 | `BEACON` | session ID 16, roster mask 6, game ID 4, protocol version 4, joinable 1, reserved 1 |
| 1 | `JOIN` | nonce 16, protocol version 4, reserved 12 |
| 2 | `GRANT` | nonce 16, assigned slot 3, result 3, roster mask 6, reserved 4 |
| 3 | `MEMBER` | ready 1, armed 1, match number 8, heard mask 6, reported player 3, SNR of that player 4, last result 3, second answer 1, reserved 5 |
| 4 | `START` | match number 8, countdown 4, roster mask 6, game ID 4, options 8, reserved 2 |
| 5 | `GAME` | phase 2, heard mask 6, game state 24 |
| 6 | `LEAVE` | reason 4, reserved 28 |
| 7 | `DIAG` | sequence 12, heard mask 6, test pattern 14 (in `LINK`: 7 and 13) |

- Mask bit `i` (least significant is 0) means player `i`. A heard mask lists players decoded in the last cycle.
- `GRANT` result: 0 accepted, 1 full, 2 version mismatch, 3 match in progress.
- `MEMBER` reports each other rostered player in turn, one per cycle. SNR is in 2 dB steps, 0–14, and 15
  means not heard.
- `MEMBER` second answer: sent 3 slots after the player's own, see Arming.
- `MEMBER` last result: winning player 0–5, 6 draw, 7 none. Disagreement raises `G02`.
- `GAME` phase: 0 playing, 1 lost, 2 left, 3 reserved.
- Reserved bits are sent as 0 and ignored on receipt.
- Any change to a frame, profile, or existing game's 24-bit state requires a new protocol version.

### 6.3 Reliability

There are no acknowledgements or retransmissions. **Frames carry current totals, not events**, so the
next frame repairs a lost one. Every body must follow this rule: receiving it twice, or missing any
number of earlier frames, must lead to the same state.

### 6.4 Latency

`latency = wait for own slot + airtime + audio pipeline`. This table assumes a 100 ms pipeline †.
Worst case means the action just missed its slot. Each lost frame adds one cycle.

| Players | N mean / worst (ms) | R mean / worst (ms) | W mean / worst (ms) | E mean / worst (ms) |
|---|---|---|---|---|
| 2 | 500 / 711 | 660 / 951 | 495 / 703 | 825 / 1199 |
| 3 | 605 / 921 | 805 / 1241 | 599 / 911 | 1012 / 1572 |
| 4 | 711 / 1132 | 951 / 1532 | 703 / 1119 | 1199 / 1945 |
| 6 | 921 / 1553 | 1241 / 2113 | 911 / 1535 | 1572 / 2692 |

Games must stay fair and readable with a 2 s delay.

## 7. Session layer

```
IDLE ─ host ─► LOBBY ─ all ready ─► ARMING ─ all armed ─► COUNTDOWN ─► MATCH ─► RESULT ─► LOBBY
     └ join ─► JOINING ─ granted ─► LOBBY
```

- **Host:** listens for two lobby cycles and one slot. If it hears another session it offers to join that instead (`L01`). It cannot
  tell a session that is in a match.
  Otherwise it picks a random session ID and sends `BEACON` in slot 0.
- **Join:** after a `BEACON`, sends `JOIN` with a random nonce in a random free slot each cycle until a
  `GRANT` echoes the nonce. When only one place is left it skips a cycle at random half of the time, so that two joining phones do not collide
  for ever. It gives up after 12 cycles (`L02`), counted afresh while the host is granting others. The same nonce always gets the same slot.
- **Host slot use in the lobby:** `BEACON` at least every second cycle, or every third while several phones wait for a `GRANT`. In between,
  `GRANT` if one is pending, otherwise `MEMBER`.
- **Session code:** every phone shows four characters derived from the session ID, so players can
  confirm they are together.
- **Arming:** the host sends `START` with countdown 15 until every member reports `armed` for that
  match number. After 8 cycles it returns to the lobby and names the missing player. A player's own slot may come too soon after
  `START` to answer it, so a member answers again 3 slots later if that slot is nobody's. Arming then takes one cycle.
- **Countdown:** the host sends `START` with countdown 2, 1, once per lobby cycle. The match
  layout and clock begin one lobby cycle after countdown 1. Hearing any one of these is enough.
- **Late start:** a player who missed them all starts from the first `GAME` frame heard (`G01`). A match begins on a lobby cycle
  boundary, which with the frame's sender and cycle number gives the start.
- **Running match:** a phone that was suspended since the arming cannot tell the start that way. While the host has not heard a player in the match, it
  replaces every second `GAME` with `START` countdown 0, whose options field is the match's cycle number (every eighth once that player is
  lost; up to cycle 255). It starts a late phone, and corrects a match clock that disagrees.
- **Match clock:** counted in samples from match start on the slot grid. All phones share it.
- **Peer loss:** a player unheard for 8 cycles is lost (`L03`). If heard again before the result
  settles, they return.
- **Out of touch:** a phone that hears nobody at all may itself be the deaf one, so it does not win. It plays on and listens. After 16 cycles its match
  ends without a winner. A host with more than one opponent then leaves the session, so that the others can finish their match.
- **Result:** the last player still playing wins. If all have lost, the latest loss time wins, and
  equal times draw. A result is final after 3 cycles with no change, once the others' heard masks show that they have this phone's state,
  and after 8 cycles in any case.
- **Return:** once its result is final, the host goes back to the lobby layout from its next slot, and sends only `BEACON` for the first three
  cycles. Others stop sending when their result is final, until a `BEACON` moves them back too. If the host is gone, the session ends.
- **Dropped:** a member that is missing from the roster in two `BEACON`s in a row joins again by itself.
- **Leaving:** a phone sends `LEAVE` in its next two slots, then stops. That takes up to 5 s, in the background: the menu shows at once, but
  no new session may open audio before the old one has closed it. When the host leaves the lobby, the session ends.
- **Hidden page or call:** the phone stays in the session and catches up if it is back before the others count it as lost.

**Seed.** `seed = mix32(sessionId × 65536 + matchNumber)`, where `mix32` is the MurmurHash3 32-bit
finalizer. Each use of randomness takes a separate stream, `mulberry32(mix32(seed XOR streamId))`.
Game rules must not use `Math.random`.

## 8. Game interface

```js
export default {
  id: 1,                       // 4-bit game ID, never reused
  name: "…",
  minPlayers: 1, maxPlayers: 6,
  create({ seed, self, roster }) {},           // → state; a roster of one is a solo game
  step(state, input) {},                       // one tick, 60 per second
  readNet(state) {},                           // → 24-bit integer, current totals; called once per frame sent
  applyNet(state, sender, phase, bits) {},     // idempotent
  status(state) {},                            // → { phase, lostAtTick, opponentsLeft }
  layout(state, size) {},                      // → where things go, with the size of one cell
  render(state, view) {},                      // draws; must not change state
  tapAt(state, layout, x, y) {},               // → input made by tapping a control, or null
  makeControls() {},                           // → turns touches and keys into one input per tick
  summary(state) {}, level(state) {},          // → what the result shows, beside the score
  hint: { touch, keys },                       // optional: one line each, shown during the countdown
  makeBot({ seed, self, skill }) {},           // → { play(state) → input }, for practice matches
}
```

- `step` is deterministic: the same seed, inputs, and `readNet` and `applyNet` calls at the same ticks give the same state.
  State is plain data, so it can be copied and compared.
- Each tick leaves in `state.events` what happened, for sound.
- The game host owns the fixed-step loop, pointer and key events, sound, and all calls to the session.
- Controls have no DOM. The host calls `resize(layout, width)`; `down`, `move`, `up` and `cancel` with a pointer ID, place and time; `keyDown`, `keyUp`
  and `uses(code)`; `begin(time)` when play starts, `release()` when it stops; and each tick `take(time)` → input, then `follow(state, time)`.
  `up` returns the place of a tap that the controls do not use; the host gives it to `tapAt`, then to `add(input)` or `tapped(x)`.
- The host and menu also read `tick`, `events`, `score` and the fields made by `newVersus` (section 8.1) from the state.
- When a player falls silent (`L03`), the session calls `applyNet` with phase left and the game's bits for "left without losing".
- When `phase` is lost, the 24 bits are defined for every game: 8 game-specific bits, then the loss
  time (16 bits, in 0.1 s on the match clock).
- A game may give `leftBits(tenths)`, the 24 bits for "left without losing" at that time on the match clock.
- **Real matches** follow the match clock: a phone that stalled catches up without input, never slows down, and cannot pause.
- Game ID 15 is the `NET` test, not a game.
- Hazards must be visible for at least 0.5 s before they take effect.
- A hazard may go to one opponent. Only the sender decides whom, and says so in its state, so phones never need to agree.
- **Practice:** a match against computer players on one phone. Players exchange only the 24-bit state, in turn, with
  the delay of real slots and some lost frames, so the rules meet the same conditions as over sound.

### 8.1 What games share

A new game is one folder in `src/games/` and one line in the menu's list. It must not copy or change the parts below. When a second
game needs something that only one has, it moves to the shared part first.

| Part | Where | A game gets | A game supplies |
|---|---|---|---|
| Host | `src/ui/play.js` | Fixed-step loop, pausing, Back, countdown, sound, result | The interface above |
| Menu | `src/ui/menu.js` | Buttons, settings for all games, best score, result text | `summary`, `level`, `score` in its state; a panel in `index.html` |
| Versus rules | `src/games/shared/versus.js` | Junk in waiting, cancelling, aiming, badges, speed-up, loss, 24-bit state | What a clear is worth, and how junk enters its board |
| Versus display | `src/games/shared/view.js` | Opponents along the top, junk meter, aim button and their taps | `layout` with the boxes and the number of rows |
| Practice | `src/session/practice.js` | Matches against bots over simulated slots | `makeBot` |
| Random streams | `src/shared/random.js` | Independent streams from one seed | Nothing: games take stream 1 for what everyone shares, `16 + self` for junk, `64 + self` for bots |
| Style and tones | `src/ui/theme.css`, `src/ui/sounds.js` | Colours and a set of named sounds | Events with those names in `state.events` |

Controls and drawing of the board belong to each game: a falling piece and a grid of blocks need different gestures.
Every game starts its state with `newVersus`, also one without junk, which then sends no attacks. Only the loss and left states are then fixed.

**Junk in waiting.** An attack first cancels the player's own pending junk, oldest first. The rest goes to the players aimed at, shared evenly.
At most 12 rows can wait; more are lost. Attacks wait in line, and only the first one's time runs. It passes two warning stages of
150 ticks each, 90 once the speed-up begins, and 30 from level 7. After both, the game lets it in.

**Speed-up.** Level 1 lasts until 90 s have passed or half the players or fewer are left. Level 2 follows 10 s later, then one more every
20 s. This ends matches.

**Bonuses.** 2, 3, 4 or 5 players aiming at you add 1, 3, 5 or 7 to an attack. Each badge then adds 25%, for at most four, rounded down.
An attack is at most 20 units. A unit of junk is a row or, if the game says so, half a row.

**Aim.** With three or more players, each chooses: a random opponent (new after every attack), everyone aiming at them, whoever has
most badges, whoever is closest to losing (stack plus pending junk), or one named player. When a choice finds nobody, or that player is
out, attacks go to a random one meanwhile. Random choices use stream `32 + self`.

**Badges.** The player whose junk entered a board last gets the credit when it ends: one badge, plus those its owner held at that moment. Later
news never changes a loss. Each phone works out all badges from the loss states it hears.

| Phase | 24-bit state, most significant first |
|---|---|
| Playing | player `to` (3), units of junk sent to `to` so far, mod 128 (7), aim mask (5), stack height (5), pending rows of junk (4) |
| Lost | credited player, 7 for none (3), badges held at the loss (5), loss time (16) |
| Left | as for lost, with credit 7 and no badges if the player had not lost |

- The aim mask covers the other five player IDs in ascending order, least significant bit first.
- Each frame carries the total for one opponent. A total that changed goes first, in up to three frames; otherwise living opponents
  take turns. Every fourth frame goes to the one who has waited longest. A lost frame therefore delays an attack but never loses it.
- The receiver queues `(new − previous) mod 128`. It believes an increase above 40 only when the next frame for it agrees. If that increase is 64
  or more, an earlier frame was wrong: it takes the new total and queues nothing.
- An attack not yet received when its sender loses is dropped.

### 8.2 Game 1: falling blocks

Name: **Quads**. It uses familiar falling-block gameplay: the seven one-sided four-cell pieces, a 10×20 board, up to six
next pieces as space allows, and a hold slot. Piece shapes, turning offsets and board size are data, not code. Presentation follows section 8.6.

**Pieces**

- Same piece order for everyone, dealt from shuffled bags on stream 1.
- A turn that does not fit tries four more offsets. Moves made while rows vanish (20 ticks) apply to the next piece.
- A resting piece locks after 30 ticks. Each move or turn restarts that time, at most 15 times until the piece reaches a new lowest row.
- A piece that cannot enter, or that locks wholly above the board, ends the player's game. So does junk that pushes blocks
  more than 20 rows above it.

**Speed.** Level *n* falls one row every 60, 50, 40, 30, 20, 10, 8, 6, 4, 2, 1 ticks. Pulled down, a piece falls a row in at most 3 ticks.

- Alone, the level rises every 10 rows.
- Against others, it follows section 8.1.

**Attack.** A clear is worth the sum of these junk rows, plus the bonuses of section 8.1:

| Part | Rows |
|---|---|
| 1, 2, 3 or 4 rows cleared | 0, 1, 2, 4 |
| Instead, with a spin: 1, 2 or 3 rows | 2, 4, 6 |
| Instead, with a small spin: 1 or 2 rows | 0, 1 |
| Back to back: four rows or any spin, when the last clear was also one | +1 |
| Combo: the 2nd, 3rd, … piece in a row to clear | +1, 1, 2, 2, 3, 3, 4, 4, 4, then 5 |
| Clean board | +4 |

A spin is a T whose last move was a turn, with at least three of the four corners around its centre filled. It is small if one of the two
corners it points to is open, unless the turn needed the last offset.

**Junk**

- Junk that has passed both warnings enters from below when a piece locks without clearing a row.
- One attack has one open column, drawn by the receiver from stream `16 + self`. It moves for 3 attacks in 10.

### 8.3 Game 2: swapping blocks

Name: **Trios**. A board of 6×12 blocks of five kinds keeps rising. The player swaps blocks that lie side by side. Three or more of a kind in a line,
across or up, disappear.

**Moving**

- Any two cells side by side can change places, also a block and an empty cell. Falling blocks can too. Clearing blocks, blocks about to fall
  and junk cannot. A swap takes 4 ticks.
- A held block goes on column by column to where the finger is. It crosses gaps, and falls where the finger
  stays for 24 ticks or lets go. Up to four touches work at once. A held block pushed aside by another finger stays there.
- A block with nothing below it hangs for 10 ticks, then falls a row every 2 ticks.

**Clearing**

- Everything that lines up in one tick is one clear. It shows for 40 ticks, then its blocks vanish one after another. What lay above falls together.
- A clear that contains a block which fell because of an earlier clear continues the **chain**. Other clears meanwhile
  do not count as links. A block that the player swaps in the air leaves the chain. The chain ends when nothing is clearing or falling from a clear.

**Rising**

- Rows are the same for everyone, from stream 1. No kind repeats side by side or one above another as dealt.
- A row takes 420 ticks at level 1 and 36 at level 11 in a match; 660 and 65 alone, where the level rises every 30 blocks.
- The stack does not rise during a clear or chain or while junk falls. After a clear it also waits 30 ticks for each block above three and 60 for each link of the chain
  after the first, at most 300. The player can raise it, a row in 12 ticks. A raise asked for during a
  clear follows it and gives up the wait.
- While the stack touches the top it does not rise, and 150 ticks run down. A clear gives back 60, and a lower stack all. At zero the player loses.
- All pauses shrink with the level, to a fifth at level 11.

**Attack**, in half rows, plus the bonuses of section 8.1 if it is not zero: one for each block above three, and *n* for the *n*th link of a chain, from the second.

**Junk**

- Junk falls from above as one slab for each attack, with half a row on top if the number is odd. It waits until nothing is clearing or falling from a clear.
- Attacks from the same player join while the last one waiting has not begun its second warning.
- A clear beside junk opens it, and any junk touching that. The lowest row of each slab becomes blocks from stream `16 + self`, which count as fallen from the clear.

### 8.4 Game 3: lifting blocks

Name: **Updraft**. Blocks of six kinds fall one by one onto a board of 8×12. The player slides them up and down within their column, never sideways.
Three or more of a kind in a line, across or up, become **burners** and lift everything that lies on them.

**Moving**

- A held block changes places with the one above or below it, a row in 4 ticks, until it is where the finger is. It goes along with a raft. Up to four
  touches work at once. Weights cannot be moved or passed.

**Flying**

- What lifts off together is one **raft**. A line gives it energy: 75 for three blocks and 25 for each further one, in rows times weight. So a raft of
  weight *w* rises 75/*w* rows, counting at least 5. Blocks weigh 1, weights 2.
- The first levels are easier: a line gives 25% more at level 1, which fades out by level 7, and there are fewer kinds of block, 4 alone and 5 in a match, with one more
  every two levels up to 6.
- A line on a flying raft pushes all of it again, 40% harder for each line before. This is how a heavy raft gets over the top.
- A block that is wholly above the top is gone. When the raft stops rising or is empty, all that left counts as one **flight**.
- A raft sinks slowly. Each column of it lands by itself. Rafts that meet go on as one, with the lines of both.
- **Shots:** the top block of a column on the ground can be flicked up at a raft above it. It joins the raft from below, moves the raft's blocks in that
  column up one row, and pushes the raft a little by its own momentum. A line this makes counts. Without a raft above, the block stays, so shots are no way
  out of a full column. Weights and burners cannot be shot. If the raft goes before the shot arrives, the block falls back.
- On the ground a burner cools for 100 ticks and is then a block of a random kind, unlike its neighbours, from stream `16 + self`.

**New blocks**

- They are the same for everyone, from stream 1, and go to all columns in turn in random order. A full column passes its block on.
- One comes every 48 ticks at level 1 and 8 at level 11 in a match; 56 and 6 alone, where the level rises every 50 blocks sent off. The player can hurry them: five
  times as many, twice as fast.
- While a column on the ground reaches the top, 240 ticks run down; a lower one gives all back. At zero the player loses. This time and cooling shrink to 40% at level 11.

**Attack**, in half rows, plus the bonuses of section 8.1 if it is not zero: one for every twelve blocks of a flight, and one for each line on the raft after the first.

**Junk**

- Junk falls as single weights, four for each unit, spread evenly over the columns. Attacks from the same player join as in *Trios*.
- A weight that has flown and lands breaks open into a block. One that leaves over the top counts like any block.

### 8.5 Mobile play

- Phones: portrait, one-handed, with targets of at least 48 CSS pixels (opponents: 44 on screens narrower than 360) and no
  browser gestures during play.
- *Quads:* drag to move one column per cell. Tap the right half to turn clockwise, the left half to turn back. Pull down to fall faster,
  flick down to drop, flick up to hold.
- *Trios:* swipe a block sideways to take it along, or just nudge it to swap once. A tap swaps with the side tapped. A swipe up raises
  one row; staying there, or holding the button, raises more. On phones of 360×600 or more, blocks are at least 40 CSS pixels wide.
- *Updraft:* swipe a block up or down to take it along, or just flick it to move one row. A flick up on the top block of a column shoots it at a raft above; the flick must still be fast as the finger lifts, so that
  a slow drag never shoots. A tap or a sideways swipe does nothing. Holding the button hurries.
  The controls are above the board, so that eight columns fit: on phones of 360×600 or more, blocks are at least 39 CSS pixels wide.
- With three or more players, tap an opponent, or the aim button, to aim.
- *Quads:* a gesture belongs to the piece it began on. When that piece locks, the rest of the gesture must not drop, hold or pull the next
  one. Only one finger drags at a time; another may tap.
- Drops, holds and moves made during a countdown are ignored. The result ignores taps for its first 0.7 s.
- Tablets and laptops: the same layout, scaled and centred. Keys: arrows, Space, Shift or C, P or Escape, and 1–4 for the aim; in *Quads* also Z and X.
- Going back, hiding the page or pressing pause stops a solo or practice game; it goes on after a new countdown.
  Going back again returns to the menu.
- 60 frames per second on mid-range phones. Drawing must never delay the modem worker.
- Colour is never the only way to tell things apart.

### 8.6 Visual and sound style

This applies to every game and page.

**Original work only.** The site must not use another game's name, logo, artwork, music, sound effects,
characters or piece colours. Pages must not describe a game by naming a commercial one.

**Visual**

- Flat geometry only: straight edges, circles and one corner radius. No bevels, gloss, gradients,
  textures or shadows.
- Art is drawn in code on canvas or as inline SVG. There are no image assets, except app icons
  generated by a script, and no web fonts; text uses the system font.
- One neutral background, one ink colour, at most four accent colours for the interface and seven piece
  colours, all defined once in `src/ui/`.
  Light and dark themes are both supported.
- *Quads:* each piece is drawn as **one solid outline**, not as four separate squares. Cells remember their piece,
  so a piece cut by a cleared row is redrawn as the shape that remains.
- Each of the seven pieces has its own flat colour and no symbol on it. Shape is the cue that does not need colour.
- *Trios:* each kind of block is a solid shape of its own as well as a colour: circle, square, triangle, diamond, cross. Nothing is drawn on top of it.
- *Updraft:* hexagon, half disc, four-pointed star, ring, hourglass, slanted bar. A burner is a square of ink with an arrow in it, and blinks before it is a block again.
- Junk is an ink outline with no fill.
- Motion is short and functional, and respects the reduced-motion setting.

**Sound**

- Effects are short tones generated in code. There are no audio files and no background music.
- Sound follows the 12 kHz limit in section 4 and can be turned off. The game must be fully playable without it.

## 9. Diagnostics

`diag.html` uses the same modules as the game, never separate copies.

| Test | Phones | Purpose |
|---|---|---|
| 1 `ENV` | 1 | Browser features and actual audio settings |
| 2 `LOOP` | 1 | Tone sweep heard by the same phone, noise floor, loopback delay; run per audio path |
| 3 `LINK` | 2 | 64 `DIAG` frames one way per profile and level: loss, SNR, echo |
| 4 `NET` | 2–6 | Full slot schedule for 60 s: loss per peer, timing, latency |
| 5 `GAME` | 2–6 | Not a test: how the links did in a real match, recorded by the game |

`LOOP` and `LINK` start at −24 dB and rise in 6 dB steps, up to the first level that passes or to 0 dB.
The `LINK` sender gets no answer, so it plays every level until someone stops it.
`LOOP` also stops if the microphone clips twice at one level. The report gives the last level used. `LOOP`
passes when every tone from 17.5 to 19.5 kHz reaches 12 dB and the delay is confirmed; `LINK` passes when fewer than 5% of frames are lost.

`LOOP` measures its delay with three audible chirps in test band T, so it still gives a delay on hardware
that cannot pass high frequencies. Three more chirps after the tones confirm the delay. If they are not heard,
the delay variation is "not measured"; if they show a shift above 20 ms, the SNRs are. SNR uses whichever is
louder: the noise before the test, or the noise beside each tone while it plays. A level that fails while
clipping, or while the delay shifts, is tried once more. If the opening chirps are not heard, the delay and SNR fields
are "not measured"; noise floor and clipping are still reported.

It also shows a live spectrum, a slot timeline and an event log, and can export 10 s of raw audio as WAV.

`NET` is a real session and match with game ID 15, so it tests the code that games use. Its 24-bit state is the time on the match clock, in
10 ms, at which the frame's payload was read. After 60 s every phone reports itself lost at that time, which ends the match. Latency is
the time from an action to its arrival at this phone, for actions spread evenly over the test: every moment since the last payload received counts
until the next one arrives, so waiting, airtime and lost frames are included. The delay inside the microphone is not seen, so it reads up to 0.1 s low. A host stays 12 slots after its own result, so that the others get theirs. A run
that ends after 10 to 55 s gives a code, but is shown as cut short. The limit of 1 s for the median is judged with up to 4 devices.

**Connection panel.** The lobby, the box behind a real match's top-left button, and the result have a "Connection" button, never the board itself. The
panel shows frames lost in both directions, signal, silences, the slot timeline, events and codes. It does not stop the match, and Back closes it
first. A switch, off by default, keeps a one-row timeline below the board, which shrinks to make room.

The `GAME` code costs no airtime: every `GAME` frame's heard mask says whether its sender heard this phone in the cycle before, so **one phone's code covers
both directions**. A player's first mask in a match is about the lobby and does not count. A player who left or was lost (`L03`) is not
expected again until heard. A code is made when a match starts, brought up to date every 10 s and closed with how it ended. The latest 10 stay in
this browser's storage and are never sent; `diag.html` lists them too. Latency is not in it, since a game's state does not carry the time.

### 9.1 Report codes

A report looks like `2A05-HGFE-…`. It contains, in order:

1. Test number (1 character).
2. Report format version of that test (1 character): `C` for `LINK`, `A` for the others. `LINK` format `A` had no
   mark for quieter levels, and its SNRs started at 0 dB.
3. Fields, each exactly one character unless stated.
4. Check (2 characters): CRC-10, polynomial 0x233, initial value 0, over all earlier 5-bit values.

Characters are Crockford base 32 (`0–9`, `A–Z` without `I L O U`), values 0–31, grouped in fours.
Numbers are divided by the listed step, rounded (SNR always down, so a code never overstates a signal) and limited to 0–30, and `Z` (31) means not measured.
A value of 0 or 30 therefore means "this or beyond". Two-character fields are plain integers, high
character first, limited to 0–1022, and `ZZ` means not measured. Feature fields are bit masks, so there
`Z` means that all five features are present, and an unmeasured feature is sent as absent.

| Test | Fields in order |
|---|---|
| `ENV` | OS; browser engine; browser major version (2 characters); features A; features B; context rate; microphone rate; base latency (10 ms); output latency (10 ms) |
| `LOOP` | audio path; transmit level (−3 dB); SNR at 15, 16, 17, 17.5, 18, 18.5, 19, 19.5 and 20 kHz (3 dB each); loopback delay (20 ms); delay variation (1 ms); noise floor (−4 dBFS); clipped samples (0 none, 1 some) |
| `LINK` | profile (plus 16 if quieter levels were not measured); audio paths (the listener's plus 4 × the sender's); transmit level (−3 dB); frames lost of 64 (2 characters); raw bit errors (1%); median SNR (2 dB, 0 means −10 dB); 10th-percentile SNR (likewise); delay spread (2 ms); size of the frequency offset, without its sign (5 Hz) |
| `GAME` | game ID; match number (2 characters); length in seconds (2 characters); how it ended; profile; own slot; players; loss from each of slots 0–5 (2%); loss of this phone's frames at each of slots 0–5 (2%); transmit level (−3 dB); weakest median SNR (2 dB, 0 means −10 dB); longest silence heard (0.5 s); longest time not heard by someone (0.5 s); recalibrations; underruns |
| `NET` | profile; own slot; players; loss from each of slots 0–5 (4%); worst transmit timing error (1 ms); latency median and 95th percentile (100 ms each); recalibrations; underruns |

| Enumerated field | Values |
|---|---|
| OS | 0 other, 1 iOS or iPadOS, 2 Android, 3 desktop |
| Browser engine | 0 other, 1 WebKit, 2 Chromium, 3 Gecko |
| Features A (bits 0–4) | HTTPS, microphone API, worklet, offline cache active, audio session API |
| Features B (bits 0–4) | `setSinkId`, wake lock, installed app, echo cancellation reported off, noise suppression reported off |
| Rates | 0 other, 1 = 48 000, 2 = 44 100, 3 = 16 000, 4 = 24 000, 5 = 96 000 |
| Profile | 0 N, 1 R, 2 W, 3 E; add 8 for test band T |
| How a match ended | 0 unknown, 1 still playing, 2 won, 3 lost, 4 draw, 5 no winner, 6 left, 7 host left, 8 lost touch, 9 crashed, 10 sound lost |

### 9.2 Event codes

`LINK` raises `P02` when a profile fails at 0 dB although its SNR reaches the target, and when it hears preambles but
never a frame. `P01` is raised when the noise floor is above −60 dBFS † and `LOOP` does not pass. `A07` and `P03` are
raised only after the 0 dB level has failed, and `A07` never on path 3, where the phone's own sound is removed.

Codes are stable: a retired code is never reused. The log shows a count, such as `A07x3`.

| Code | Meaning | Code | Meaning |
|---|---|---|---|
| `S01` | Not HTTPS | `P01` | Strong noise in the modem band |
| `S02` | No microphone API | `P02` | Preambles heard, but frames fail |
| `S03` | No audio worklet | `P03` | Weak signal |
| `S04` | Offline cache incomplete | `P04` | Frames from another session |
| `S05` | Protocol version mismatch | `P05` | Echo longer than the guard |
| `S06` | Modem worker did not start | | |
| `A01` | Microphone permission denied | `L01` | Another session is active nearby |
| `A02` | No microphone found | `L02` | Join timed out |
| `A03` | Sample rate is not 48 kHz | `L03` | Player lost |
| `A04` | Audio processing could not be turned off | `L04` | Two phones used one slot |
| `A05` | Audio interrupted or suspended | `L05` | Slot grid lost |
| `A06` | Microphone is silent | `L06` | Transmission skipped: too late |
| `A07` | Own transmission not heard | `L07` | Join refused |
| `A08` | Loopback delay changed | `G01` | Match started late |
| `A09` | Microphone clipping; in a session, not by the phone's own sound | `G02` | Phones reported different results |
| `A10` | Audio underrun | | |

### 9.3 The `LINK` run

One phone sends and one listens. The listener is told nothing: every frame says where in the run it belongs.

- A run has one **block** for each level and chosen profile: all profiles at −24 dB in the order N, R, W, E, then all
  at −18 dB, and so on. A block is 64 frames in consecutive slots, then 0.5 s of silence.
- `DIAG` fields, with sender 0 and cycle `n mod 4` for frame `n` of a block:
  - *sequence*: `64 × s + n`, where the transmit level is `−3 × s` dB
  - *run description*: 7 bits: 0–3 are the profiles in the run (N, R, W, E), 4 is test band T, and 5–6 are the
    sender's audio path
  - *test pattern*: the top 13 bits of the low 32 bits of `(128 × sequence + run description) × 0x9E3779B1`
- The listener searches for every profile in both bands. The first frame it decodes gives the schedule, and
  every good frame corrects the timing. It then goes back to the start of that block, so earlier losses count.
- A block counts only if it was heard from its start. A profile whose quieter blocks were not all heard is marked.
- A frame missing from ±10 ms is looked for within ±50 ms. After three failures in a row the listener also searches
  afresh, and follows the sender once two frames agree on a new timing. If that moved by less than 1 s, audio was skipped, and
  measuring resumes from the first failure. Otherwise the sender was restarted, and its new run is measured.
- Raw bit errors and both SNRs cover all 64 frames, since the listener knows what was sent. Delay spread and
  frequency offset are medians over the good frames. Noise inside the band is measured in the silence after each block.
- A profile gets one report: for the first level that passed, or for 0 dB if none did. **A search that did not
  reach the end of the 0 dB block gives no report**, only a message, because a sender that was stopped must not look like a
  bad link. The listener ends when every profile is settled, the run is over, or three blocks bring no trace of the sender.
