/*
 * BeatEngine — looped beat / entrance-cue transport for the rehearsal page.
 *
 * The timing model is deliberately independent of the playback backend so the
 * exact timing rules can be unit tested with a fake clock and a recording
 * audio backend:
 *
 *   buildBeatMap(steps)
 *     steps = [{ beats: <int total beats incl. rests>, cue: <bool entrance> }]
 *     Every step owns a consecutive run of beats.  A cued step gets its
 *     warning sound exactly one beat before its first beat; for the first
 *     step of the selected loop that position wraps to the final beat of the
 *     last step (the cue therefore sounds on the last beat of the previous
 *     turn around the loop).
 *
 *   Tempo change (setBpm)
 *     The elapsed *fraction* of the beat currently unfolding is preserved.
 *     The remaining fraction is timed at the new beat duration:
 *       nextBeatAt = changeAt + (1 - fraction) * (60 / newBpm)
 *
 *   Pause / resume
 *     pause() freezes {beat, fraction} and cancels every scheduled sound;
 *     play() resumes so the next beat lands after exactly the remaining
 *     fraction at the current tempo (the frozen beat is not re-triggered).
 *
 *   Cancellation
 *     Every scheduled beat point is a record with a cancellable backend
 *     handle.  Tempo changes cancel old points whose sound time is still in
 *     the future; pause cancels all of them and silences ringing nodes.
 *
 *   Freeze resilience
 *     The scheduler writes audio events AHEAD (default 0.8s, longer than the
 *     300ms self-test freeze).  Once handed to Web Audio they play on the
 *     audio thread even while the foreground/main thread is blocked.  The UI
 *     derives its highlight from backend.now(), so after a freeze it snaps
 *     directly to the current beat/step instead of animating through missed
 *     frames.
 *
 * UMD: works in a browser global (`window.BeatEngine`) and in Node.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.BeatEngine = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var MIN_BPM = 30;
  var MAX_BPM = 300;
  var DEFAULT_AHEAD_SECONDS = 0.8; // > 300ms foreground freeze
  var DEFAULT_INTERVAL_MS = 25;
  var TIME_EPS = 1e-7;
  var PAST_EPS = 0.005; // sub-tick lateness treated as "already due"

  function clampBpm(value) {
    var n = Number(value);
    if (!isFinite(n)) n = 96;
    return Math.min(MAX_BPM, Math.max(MIN_BPM, Math.round(n)));
  }

  function mod(n, m) {
    return ((n % m) + m) % m;
  }

  function clampInt(value, min, max, fallback) {
    var n = parseInt(value, 10);
    if (!isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  // -------------------------------------------------------------------------
  // Pure beat-map construction
  // -------------------------------------------------------------------------

  /**
   * @param {Array<{beats:number, cue?:boolean}>} rawSteps
   * @returns {{entries:Array, total:number, starts:number[]}}
   */
  function buildBeatMap(rawSteps) {
    var steps = (rawSteps || []).map(function (s) {
      var beats = clampInt(s && s.beats, 1, 64, 4);
      return { beats: beats, cue: !!(s && s.cue) };
    });

    var entries = [];
    var starts = [];
    var total = 0;

    steps.forEach(function (step, stepIndex) {
      starts.push(total);
      for (var b = 0; b < step.beats; b += 1) {
        entries.push({
          index: total + b,
          stepIndex: stepIndex,
          beatInStep: b,
          beatCountInStep: step.beats,
          isStepStart: b === 0,
          cue: false,
          cueForStep: null
        });
      }
      total += step.beats;
    });

    if (total === 0) {
      // Defensive: callers normally keep at least one 1-beat step.
      entries.push({
        index: 0,
        stepIndex: 0,
        beatInStep: 0,
        beatCountInStep: 1,
        isStepStart: true,
        cue: false,
        cueForStep: null
      });
      total = 1;
      starts = [0];
    }

    // Entrance warnings: exactly one beat before the cued step's first beat.
    // A cue on the first selected step wraps to the final beat of the loop,
    // i.e. the last beat of the previous turn.
    steps.forEach(function (step, stepIndex) {
      if (!step.cue) return;
      var cueIndex = mod(starts[stepIndex] - 1, total);
      entries[cueIndex].cue = true;
      entries[cueIndex].cueForStep = stepIndex;
    });

    return { entries: entries, total: total, starts: starts, steps: steps };
  }

  // -------------------------------------------------------------------------
  // Recording backend for deterministic self-tests / Node
  // -------------------------------------------------------------------------

  function createRecordingBackend(startNow) {
    var backend = {
      currentNow: startNow || 0,
      events: [],
      now: function () {
        return backend.currentNow;
      },
      advance: function (seconds) {
        backend.currentNow += seconds;
        return backend.currentNow;
      },
      schedule: function (at, kind, info) {
        var event = {
          at: at,
          kind: kind, // "beat" | "cue"
          info: info || null,
          cancelled: false
        };
        backend.events.push(event);
        return {
          cancel: function () {
            event.cancelled = true;
          }
        };
      }
    };
    return backend;
  }

  // -------------------------------------------------------------------------
  // Real Web Audio backend
  // -------------------------------------------------------------------------

  function createWebAudioBackend(audioContext) {
    var Ctor =
      (typeof window !== "undefined" &&
        (window.AudioContext || window.webkitAudioContext)) ||
      null;
    var ctx = audioContext || (Ctor ? new Ctor() : null);
    if (!ctx) {
      throw new Error("Web Audio is not available in this environment.");
    }

    function makeVoice(at, kind) {
      var nodes = [];
      var stopped = false;

      function tone(freq, startOffset, duration, peak, type) {
        var osc = ctx.createOscillator();
        var gain = ctx.createGain();
        var t = at + startOffset;
        osc.type = type || "triangle";
        osc.frequency.setValueAtTime(freq, t);
        gain.gain.setValueAtTime(0.0001, t);
        gain.gain.exponentialRampToValueAtTime(peak, t + 0.008);
        gain.gain.exponentialRampToValueAtTime(0.0001, t + duration);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t);
        osc.stop(t + duration + 0.03);
        nodes.push(osc, gain);
        osc.onended = function () {
          try {
            osc.disconnect();
            gain.disconnect();
          } catch (e) {
            /* already disconnected */
          }
        };
      }

      if (kind === "cue") {
        // Bright two-note warning, clearly distinct from the woody beat.
        tone(1318.51, 0, 0.1, 0.32, "sine"); // E6
        tone(1760.0, 0.09, 0.16, 0.3, "sine"); // A6
      } else {
        tone(659.25, 0, 0.07, 0.5, "triangle"); // E5 click
      }

      return {
        cancel: function () {
          if (stopped) return;
          stopped = true;
          nodes.forEach(function (node) {
            try {
              if (typeof node.stop === "function") node.stop(0);
            } catch (e) {
              /* not started / already stopped */
            }
            try {
              node.disconnect();
            } catch (e) {
              /* already disconnected */
            }
          });
        }
      };
    }

    return {
      ctx: ctx,
      now: function () {
        return ctx.currentTime;
      },
      unlock: function () {
        if (ctx.state === "suspended" && typeof ctx.resume === "function") {
          return ctx.resume();
        }
        return Promise.resolve();
      },
      schedule: function (at, kind /*, info */) {
        return makeVoice(at, kind);
      }
    };
  }

  // -------------------------------------------------------------------------
  // Engine
  // -------------------------------------------------------------------------

  function BeatEngine(options) {
    options = options || {};
    this.backend =
      options.backend ||
      (typeof window !== "undefined" ? createWebAudioBackend() : null);
    if (!this.backend) {
      throw new Error(
        "BeatEngine requires a backend (no window/Web Audio available)."
      );
    }
    this.intervalMs = options.intervalMs || DEFAULT_INTERVAL_MS;
    this.aheadSeconds =
      typeof options.aheadSeconds === "number"
        ? options.aheadSeconds
        : DEFAULT_AHEAD_SECONDS;
    this.onUpdate = typeof options.onUpdate === "function" ? options.onUpdate : null;

    // In tests pass a manual timer (returns a constant id); the suite calls
    // tick() itself.
    this.setTimer =
      options.setTimer ||
      function (fn, ms) {
        return setInterval(fn, ms);
      };
    this.clearTimer =
      options.clearTimer ||
      function (id) {
        clearInterval(id);
      };

    this.bpm = clampBpm(options.bpm || 96);
    this.dur = 60 / this.bpm;
    this.setSteps(options.steps || [{ beats: 4, cue: false }]);

    this.playing = false;
    this.timerId = null;
    this.records = []; // {absBeat, time, loopIndex, kind, handle}

    // Position anchor: absBeat sounds at anchorTime; following beats every dur.
    this.anchorAbs = 0;
    this.anchorTime = 0;
    this.paused = null; // {absBeat, frac}

    // Scheduling cursor: the next absolute beat that has NOT been handed to
    // the backend yet.  It only moves forward, so a beat is never scheduled
    // twice even when the interval and rAF both call tick().
    this.nextAbs = 0;
    this.nextTime = 0;
  }

  BeatEngine.MIN_BPM = MIN_BPM;
  BeatEngine.MAX_BPM = MAX_BPM;
  BeatEngine.buildBeatMap = buildBeatMap;
  BeatEngine.createRecordingBackend = createRecordingBackend;
  BeatEngine.createWebAudioBackend = createWebAudioBackend;

  BeatEngine.prototype.setSteps = function (rawSteps) {
    this.beatMap = buildBeatMap(rawSteps);
    this.steps = this.beatMap.steps;
    this.total = this.beatMap.total;
    return this.beatMap;
  };

  /**
   * Replace step config.  While playing/paused, preserve the current musical
   * position (step + beat-in-step + fraction) when the new config still has
   * that step.  Used for beat-count / cue edits; range changes call reset().
   */
  BeatEngine.prototype.updateSteps = function (rawSteps, at) {
    at = at === undefined ? this.backend.now() : at;
    var state = this.getState(at);
    var keep =
      this.playing || this.paused
        ? { stepIndex: state.stepIndex, beatInStep: state.beatInStep, frac: state.frac }
        : null;

    this.cancelAll();
    this.setSteps(rawSteps);

    if (keep && keep.stepIndex < this.steps.length) {
      var beatCount = this.steps[keep.stepIndex].beats;
      var bi = Math.min(keep.beatInStep, beatCount - 1);
      var frac = bi === keep.beatInStep ? keep.frac : 0;
      var absBeat = this.beatMap.starts[keep.stepIndex] + bi;
      if (this.playing) {
        this.anchorAtPosition(absBeat, frac, at);
        this.tick();
      } else {
        this.paused = { absBeat: absBeat, frac: frac };
      }
    } else {
      this.paused = null;
      this.anchorAbs = 0;
      this.anchorTime = 0;
      this.nextAbs = 0;
      this.nextTime = 0;
    }
    this.emit();
  };

  BeatEngine.prototype.reset = function () {
    this.playing = false;
    this.stopTimer();
    this.cancelAll();
    this.paused = null;
    this.anchorAbs = 0;
    this.anchorTime = 0;
    this.nextAbs = 0;
    this.nextTime = 0;
    this.emit();
  };

  BeatEngine.prototype.startTimer = function () {
    if (this.timerId !== null) return;
    var self = this;
    this.timerId = this.setTimer(function () {
      self.tick();
    }, this.intervalMs);
  };

  BeatEngine.prototype.stopTimer = function () {
    if (this.timerId !== null) {
      this.clearTimer(this.timerId);
      this.timerId = null;
    }
  };

  BeatEngine.prototype.emit = function () {
    if (this.onUpdate) this.onUpdate(this.getState());
  };

  BeatEngine.prototype.reanchor = function (absBeat, at, frac) {
    this.anchorAbs = absBeat;
    this.anchorTime = at - frac * this.dur;
  };

  /**
   * Anchor on a partially-elapsed beat and point the scheduling cursor at the
   * NEXT beat.  The remaining physical time is (1 - frac) * current dur.
   */
  BeatEngine.prototype.anchorAtPosition = function (absBeat, frac, at) {
    this.reanchor(absBeat, at, frac);
    this.nextAbs = absBeat + 1;
    this.nextTime = at + (1 - frac) * this.dur;
  };

  /** Position on the infinite absolute-beat timeline at audio time `at`. */
  BeatEngine.prototype.positionAt = function (at) {
    var elapsed = at - this.anchorTime;
    var dur = this.dur;
    var n = Math.floor(elapsed / dur);
    var frac = (elapsed - n * dur) / dur;
    if (frac < 0) frac = 0;
    if (frac >= 1 - 1e-9) {
      n += 1;
      frac = 0;
    }
    return { absBeat: this.anchorAbs + n, frac: frac };
  };

  BeatEngine.prototype.timeOf = function (absBeat) {
    return this.anchorTime + (absBeat - this.anchorAbs) * this.dur;
  };

  BeatEngine.prototype.prune = function (now) {
    // Drop records well after they have sounded; they are only retained so
    // callers/tests can inspect what was scheduled and cancelled.
    this.records = this.records.filter(function (rec) {
      return rec.time >= now - 1.0;
    });
  };

  BeatEngine.prototype.scheduleOne = function (absBeat, atTime) {
    var loopIndex = mod(absBeat, this.total);
    var entry = this.beatMap.entries[loopIndex];
    var kind = entry.cue ? "cue" : "beat";
    var info = { entry: entry, loopIndex: loopIndex, absBeat: absBeat };
    var handle = this.backend.schedule(atTime, kind, info);
    this.records.push({
      absBeat: absBeat,
      time: atTime,
      loopIndex: loopIndex,
      kind: kind,
      handle: handle
    });
  };

  /** Main lookahead scheduler iteration (also called by rAF / tests). */
  BeatEngine.prototype.tick = function () {
    if (!this.playing) return;
    var now = this.backend.now();
    this.prune(now);

    // If the cursor fell behind real time (main thread blocked far longer
    // than the lookahead), skip missed beats instead of bursting them.
    if (this.nextTime < now - PAST_EPS) {
      var pos = this.positionAt(now);
      this.nextAbs = pos.absBeat + 1;
      this.nextTime = this.timeOf(this.nextAbs);
    }

    var limit = now + this.aheadSeconds + TIME_EPS;
    var guard = 0;
    while (this.nextTime <= limit && guard < 4096) {
      this.scheduleOne(this.nextAbs, this.nextTime);
      this.nextAbs += 1;
      this.nextTime += this.dur;
      guard += 1;
    }
  };

  /** Cancel old-tempo beat points that have not sounded yet. */
  BeatEngine.prototype.cancelFuture = function (at) {
    var kept = [];
    this.records.forEach(function (rec) {
      if (rec.time > at + TIME_EPS) {
        try {
          rec.handle.cancel();
        } catch (e) {
          /* backend handle already gone */
        }
      } else {
        kept.push(rec);
      }
    });
    this.records = kept;
  };

  /** Cancel every scheduled point; used by pause() for immediate silence. */
  BeatEngine.prototype.cancelAll = function () {
    this.records.forEach(function (rec) {
      try {
        rec.handle.cancel();
      } catch (e) {
        /* ignore */
      }
    });
    this.records = [];
  };

  BeatEngine.prototype.play = function (at) {
    if (this.playing) return;
    if (at === undefined) at = this.backend.now();

    if (this.paused) {
      var resume = this.paused;
      this.paused = null;
      this.reanchor(resume.absBeat, at, resume.frac);
      if (resume.frac <= 1e-9) {
        // Frozen exactly on a beat attack: sound it again at resume time.
        this.nextAbs = resume.absBeat;
        this.nextTime = at;
      } else {
        // Continue in place: next attack after the remaining fraction.
        this.nextAbs = resume.absBeat + 1;
        this.nextTime = at + (1 - resume.frac) * this.dur;
      }
    } else {
      this.reanchor(0, at, 0);
      this.nextAbs = 0;
      this.nextTime = at;
    }
    this.playing = true;
    this.startTimer();
    this.tick();
    this.emit();
  };

  BeatEngine.prototype.pause = function (at) {
    if (!this.playing) return;
    if (at === undefined) at = this.backend.now();
    var pos = this.positionAt(at);
    this.paused = { absBeat: pos.absBeat, frac: pos.frac };
    this.playing = false;
    this.stopTimer();
    // Stops future points and cuts any still-ringing blip.
    this.cancelAll();
    this.emit();
  };

  BeatEngine.prototype.setBpm = function (bpm, at) {
    if (at === undefined) at = this.backend.now();

    // Fraction of the current beat elapsed UNDER THE OLD TEMPO.  This must be
    // measured before this.dur is replaced.
    var pos = this.playing ? this.positionAt(at) : null;

    this.bpm = clampBpm(bpm);
    this.dur = 60 / this.bpm;

    if (!this.playing) {
      // While paused the frozen fraction is tempo-independent; the new
      // duration applies to the remaining proportion on resume.
      this.emit();
      return;
    }

    // Old, not-yet-sounded schedule is invalid.
    this.cancelFuture(at);
    // Re-anchor so the same fraction maps onto the new beat duration and the
    // cursor targets the next beat at at + (1-frac) * newDur.
    this.anchorAtPosition(pos.absBeat, pos.frac, at);
    this.tick();
    this.emit();
  };

  BeatEngine.prototype.getState = function (at) {
    if (at === undefined) at = this.backend.now();
    var absBeat;
    var frac;
    if (this.playing) {
      var pos = this.positionAt(at);
      absBeat = pos.absBeat;
      frac = pos.frac;
    } else if (this.paused) {
      absBeat = this.paused.absBeat;
      frac = this.paused.frac;
    } else {
      absBeat = this.anchorAbs || 0;
      frac = 0;
    }
    var loopIndex = mod(absBeat, this.total);
    var entry = this.beatMap.entries[loopIndex];
    return {
      playing: this.playing,
      paused: !!this.paused,
      bpm: this.bpm,
      absBeat: absBeat,
      loopIndex: loopIndex,
      frac: frac,
      entry: entry,
      stepIndex: entry.stepIndex,
      beatInStep: entry.beatInStep,
      totalBeats: this.total
    };
  };

  return BeatEngine;
});
