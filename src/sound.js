/* Background music, on by default, behind one button that reads SOUND: OFF or
 * SOUND: ON, a playlist that plays through in order and
 * wraps, or in a random order when SHUFFLE is on.
 *
 * The tracks are referenced by URL rather than inlined. They come to ~26MB,
 * so inlining would make every visitor pay for audio most of them never turn
 * on. The URL is absolute rather than
 * relative because the standalone file gets opened from contexts with no base
 * URL, where a relative path silently resolves to nothing. Nothing beyond the
 * first track is fetched until it is due to play.
 *
 * An <audio> element, not decodeAudioData. Web Audio decodes to uncompressed
 * Float32, so a three-minute track at 44.1kHz stereo would sit resident at ~60MB, and
 * all that buys is sample-accurate scheduling that background music has no use
 * for. click.js is the opposite case and correctly uses Web Audio: its sounds
 * are milliseconds long and have to land on the exact edge of a press.
 *
 * On is the default, and the choice is remembered. Browsers block autoplay
 * with sound until a gesture, so "on" is attempted rather than assumed: if it
 * is refused, the control shows SOUND OFF and the visitor's first tap or key
 * press anywhere starts the music, instead of showing SOUND ON over silence.
 * Only someone who has pressed SOUND ON then SOUND OFF stays silent.
 *
 * There is deliberately no fade. It was written with one and removed: ramping
 * up from zero means the element spends its first moments silent, and Chrome
 * treats silent media in a backgrounded page as video-only and pauses it to
 * save power, which rejects the pending play() with an AbortError. Anyone who
 * turned sound on and changed tab inside the fade got nothing. The ramp can't
 * be moved to a Web Audio gain node either: MediaElementSource on a
 * cross-origin stream without CORS outputs silence, and these tracks are
 * cross-origin by design. Starting at the target level costs a soft entry;
 * stopping dead is what someone muting is asking for anyway.
 */
/* SHUFFLE is an action, not a toggle: every press jumps to a random track and
 * the playlist carries on in random order from there. It started as a
 * remembered on/off toggle, and that failed twice over. Turning it on only
 * changed what played next, so a press mid-song did nothing audible; and once
 * it was remembered as on, the first press of a later visit turned it off,
 * so it took two presses to hear anything. Nobody at a social night is after
 * strict album order, so there is no way back to it short of a reload.
 *
 * Random order draws from a bag: every track plays once before any repeats,
 * and the bag is refilled without the track that just finished so the same
 * song never plays twice back to back.
 *
 * A track that fails to load is skipped. Only when every track has failed in a
 * row does the control give up and fall back to SOUND OFF.
 */
(() => {
  const TRACKS = "{{TRACKS}}";
  const KEY = "aienai-sound";
  // Background level. The tracks are mastered loud, so they carry the room
  // from down here.
  const VOLUME = 0.3;

  const group = document.querySelector(".sound");
  if (!group || !TRACKS.length) return;

  const toggle = group.querySelector("[data-sound]");
  const shuffleButton = group.querySelector("[data-shuffle]");

  let audio = null;
  let armed = false;
  // The standing intent, which is not the same as whether audio is playing:
  // between a click and play() resolving, this is already true.
  let wanted = false;
  // Bumped on every change of intent. A play() that resolves after the visitor
  // has asked for silence checks this and stands down rather than showing it playing
  // over their decision.
  let gen = 0;
  let current = -1;
  let shuffled = false;
  let bag = [];
  // Consecutive load failures, reset whenever a track actually plays.
  let failures = 0;

  // localStorage throws rather than returning null under some privacy settings,
  // and is missing outright for a file:// page in a few browsers. Neither is
  // reason to lose the control, so reads and writes are both best effort.
  const remember = (key, value) => {
    try {
      localStorage.setItem(key, value);
    } catch {}
  };

  const recall = (key) => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  };

  // What the control shows, which a click acts on. Separate from `wanted`: a
  // restore refused by the autoplay policy is wanted but shown muted, and a
  // click then means "play", not "stop".
  let shown = false;

  function paint(on) {
    shown = on;
    toggle.classList.toggle("is-on", on);
    toggle.textContent = on ? "SOUND: ON" : "SOUND: OFF";
  }

  function paintShuffle() {
    if (!shuffleButton) return;
    shuffleButton.classList.toggle("is-current", shuffled);
  }


  function refillBag() {
    bag = TRACKS.map((_, i) => i).filter((i) => i !== current || TRACKS.length === 1);
    // Fisher-Yates.
    for (let i = bag.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [bag[i], bag[j]] = [bag[j], bag[i]];
    }
  }

  function nextIndex() {
    if (!shuffled) return (current + 1) % TRACKS.length;
    if (!bag.length) refillBag();
    return bag.pop();
  }

  function load(index) {
    current = index;
    if (shuffled) bag = bag.filter((i) => i !== index);
    audio.src = TRACKS[index];
  }

  // Waiting for the first gesture after a blocked autoplay. Both listeners have
  // to come off together, so neither uses { once: true }.
  function arm() {
    if (armed) return;
    armed = true;
    addEventListener("pointerdown", wake);
    addEventListener("keydown", wake);
  }

  function disarm() {
    if (!armed) return;
    armed = false;
    removeEventListener("pointerdown", wake);
    removeEventListener("keydown", wake);
  }

  // A press on the toggle itself is left to its click handler. Starting here
  // too made one tap count twice: pointerdown started the music, play()
  // resolved and painted SOUND ON before the click landed, and the click then
  // read that as a request to stop. Staying armed costs nothing, because the
  // click's start() disarms.
  function wake(event) {
    if (toggle.contains(event.target)) return;
    disarm();
    start(false);
  }

  function play(asked, mine) {
    audio.volume = VOLUME;
    // Older Safari returns undefined from play() rather than a promise.
    Promise.resolve(audio.play())
      .then(() => {
        if (gen !== mine) return;
        paint(true);
        remember(KEY, "on");
      })
      .catch((error) => {
        if (gen !== mine) return;
        // AbortError means a newer load replaced this one, and a source that
        // won't play also fires "error", which skips to the next track. Only
        // the autoplay policy is this handler's business.
        if (error && error.name !== "NotAllowedError") return;
        paint(false);
        if (asked) {
          // Refused straight after a real click: don't leave behind a
          // preference that can't be honoured.
          remember(KEY, "off");
        } else {
          // Expected on a fresh load, where the policy wants a gesture first.
          // The preference stands and the next interaction anywhere starts it.
          arm();
        }
      });
  }

  function advance() {
    load(nextIndex());
    play(false, gen);
  }

  /* `asked` separates a click to unmute from a restore on load. A click gets
   * optimistic feedback, because play() doesn't resolve until audio actually
   * starts and over a few MB that is a visible wait in which the control would
   * feel dead. A restore gets none, because it is expected to be refused. */
  function start(asked) {
    const mine = ++gen;
    disarm();
    wanted = true;

    if (asked) {
      paint(true);
      remember(KEY, "on");
    }

    if (!audio) {
      audio = new Audio();
      // Bound once, so they outlive any single call and can't close over a
      // generation.
      audio.addEventListener("ended", () => {
        if (wanted) advance();
      });
      audio.addEventListener("playing", () => {
        failures = 0;
      });
      // The standalone file opened offline, or the host moving out from under
      // a URL, both land here. Skip the track; if every one has failed, revert
      // quietly. This is a holding page, not a player, and an error nobody can
      // act on is worse than silence.
      audio.addEventListener("error", () => {
        if (!wanted) return;
        if (++failures < TRACKS.length) {
          advance();
          return;
        }
        failures = 0;
        wanted = false;
        paint(false);
        remember(KEY, "off");
      });
      load(shuffled ? Math.floor(Math.random() * TRACKS.length) : 0);
    }

    play(asked, mine);
  }

  function stop() {
    gen++;
    disarm();
    wanted = false;
    paint(false);
    remember(KEY, "off");
    if (audio) audio.pause();
  }

  toggle.addEventListener("click", () => (shown ? stop() : start(true)));
  if (shuffleButton) {
    shuffleButton.addEventListener("click", () => {
      if (!shuffled) {
        shuffled = true;
        bag = [];
        paintShuffle();
      }
      if (!audio || TRACKS.length < 2) return;
      // Playing: cut to the new track now. Off: queue it, so the next unmute starts
      // somewhere new rather than resuming the old song.
      if (wanted) advance();
      else load(nextIndex());
    });
  }

  // Clears the preference the old toggle stored, which nothing reads now.
  try {
    localStorage.removeItem("aienai-shuffle");
  } catch {}
  // On unless this visitor has turned it off before.
  if (recall(KEY) !== "off") start(false);
})();
