/*
 * Deterministic in-page self tests for BeatEngine.
 *
 * Three required rehearsal-page scenarios:
 *   1. 循环入场   — loop entrance cue, including wrap to the previous turn's
 *                   final beat for the first step of the selection.
 *   2. 半拍改速   — tempo change exactly halfway through a beat; the remaining
 *                   half-fraction is timed at the new tempo, and the old
 *                   scheduled beat point is cancelled.
 *   3. 短时卡顿   — a 300ms main-thread freeze; pre-scheduled audio events
 *                   cover the gap and the post-freeze state lands directly on
 *                   the current step.
 * Plus:
 *   4. 暂停/继续  — pause freezes the fraction and cancels pending points;
 *                   resume continues from the exact same position.
 *
 * UMD: browser global `RehearseSelfTest`, Node module exports `runAll`.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./beat-engine.js"));
  } else {
    root.RehearseSelfTest = factory(root.BeatEngine);
  }
})(typeof self !== "undefined" ? self : this, function (BeatEngine) {
  "use strict";

  var createRecordingBackend = BeatEngine.createRecordingBackend;

  function makeEngine(steps, bpm, startNow) {
    var backend = createRecordingBackend(startNow || 0);
    var engine = new BeatEngine({
      steps: steps,
      bpm: bpm,
      backend: backend,
      // Manual scheduling: the test drives engine.tick().
      setTimer: function () {
        return 0;
      },
      clearTimer: function () {}
    });
    return { engine: engine, backend: backend };
  }

  // Advance the fake clock in small slices, running the scheduler each slice
  // (roughly emulates a 25ms interval without blocking anything).
  function advanceWithTicks(rig, seconds, slice) {
    slice = slice || 0.05;
    var elapsed = 0;
    while (elapsed < seconds - 1e-12) {
      var dt = Math.min(slice, seconds - elapsed);
      rig.backend.advance(dt);
      elapsed += dt;
      rig.engine.tick();
    }
  }

  function nonCancelled(events) {
    return events.filter(function (e) {
      return !e.cancelled;
    });
  }

  function assert(condition, message) {
    if (!condition) throw new Error(message);
  }

  function closeTo(actual, expected, eps) {
    return Math.abs(actual - expected) <= (eps || 1e-9);
  }

  // -------------------------------------------------------------------------
  // 1. Looped entrance cues, with wrap-around for the first selected step.
  // -------------------------------------------------------------------------
  function testLoopEntrance() {
    // Two steps, two beats each; both are entrances.
    var map = BeatEngine.buildBeatMap([
      { beats: 2, cue: true },
      { beats: 2, cue: true }
    ]);
    assert(map.total === 4, "总拍数应为 4，实际 " + map.total);
    assert(map.entries[1].cue === true, "第 2 步的预告应在其前一拍（拍 1）");
    assert(map.entries[3].cue === true, "首步的循环预告必须落在末拍（拍 3）");
    assert(map.entries[3].cueForStep === 0, "末拍预告的对象应是循环首步");
    assert(map.entries[0].cue === false, "首步正拍本身不是预告拍");

    // Only the first step cued, with an odd beat count: cue wraps to last beat.
    var wrapped = BeatEngine.buildBeatMap([
      { beats: 2, cue: true },
      { beats: 3, cue: false }
    ]);
    assert(wrapped.total === 5, "总拍数应为 5");
    assert(wrapped.entries[4].cue === true, "首步预告应包到整段最后一拍（拍 4）");
    assert(wrapped.entries[4].cueForStep === 0, "拍 4 应预告第 1 步");

    // Full timeline over two turns at 60 BPM (1s per beat).
    var rig = makeEngine(
      [
        { beats: 2, cue: true },
        { beats: 2, cue: true }
      ],
      60
    );
    rig.engine.play(0);
    rig.engine.tick();
    advanceWithTicks(rig, 8.2);

    var live = nonCancelled(rig.backend.events).slice().sort(function (a, b) {
      return a.at - b.at;
    });
    var byTime = {};
    live.forEach(function (e) {
      byTime[e.at.toFixed(3)] = e;
    });

    [0, 1, 2, 3, 4, 5, 6, 7, 8].forEach(function (t) {
      assert(byTime[t.toFixed(3)], "缺少 t=" + t + " 的拍点");
    });
    function kindAt(t) {
      return byTime[t.toFixed(3)] && byTime[t.toFixed(3)].kind;
    }
    assert(kindAt(0) === "beat", "t=0 首步正拍应为普通拍");
    assert(kindAt(1) === "cue", "t=1 应为第 2 步的预告音");
    assert(kindAt(2) === "beat", "t=2 第 2 步正拍应为普通拍");
    assert(kindAt(3) === "cue", "t=3 应为包到上一轮末拍的首步预告音");
    assert(kindAt(4) === "beat", "t=4 循环首步正拍应为普通拍");
    assert(kindAt(5) === "cue", "t=5 应为第 2 步预告音");
    assert(kindAt(7) === "cue", "t=7 应为下一轮首步的 wrap 预告音");
    assert(kindAt(8) === "beat", "t=8 应为下一轮首步正拍");

    // The wrap cue at t=3 is exactly one beat before the next first-step downbeat.
    var cue3 = byTime["3.000"];
    var down4 = byTime["4.000"];
    assert(
      closeTo(down4.at - cue3.at, 1),
      "循环首步预告必须距首步正拍正好一拍"
    );
    assert(down4.info.entry.stepIndex === 0, "t=4 必须是第 1 步");

    return "预告位：第2步前一拍 + 循环首步包到上一轮末拍；两圈时间线正确";
  }

  // -------------------------------------------------------------------------
  // 2. Tempo change at the halfway point of a beat.
  // -------------------------------------------------------------------------
  function testHalfBeatTempoChange() {
    // Double the tempo at t=0.5 (old beat = 1s at 60 BPM).
    var rig = makeEngine([{ beats: 8, cue: false }], 60);
    rig.engine.play(0);
    advanceWithTicks(rig, 0.3); // schedules the old-tempo beat at t=1.0

    var oldOne = rig.backend.events.filter(function (e) {
      return closeTo(e.at, 1.0);
    })[0];
    assert(oldOne, "改速前应已按旧速度排好 t=1.0 的拍点");

    rig.backend.advance(0.2); // now t=0.5 — exactly half of the t=0 beat
    var before = rig.engine.getState();
    assert(closeTo(before.frac, 0.5, 1e-9), "改速点应位于当前拍半拍处");

    rig.engine.setBpm(120); // new duration 0.5s
    assert(oldOne.cancelled === true, "旧速度排好的 t=1.0 拍点必须被取消");

    // Remaining half fraction at new tempo: 0.5 * 0.5s = 0.25s after t=0.5.
    var at75 = rig.backend.events.filter(function (e) {
      return closeTo(e.at, 0.75) && !e.cancelled;
    });
    assert(at75.length === 1, "应在 t=0.75 按新速度补排下一拍");

    advanceWithTicks(rig, 1.0);
    var liveTimes = nonCancelled(rig.backend.events)
      .map(function (e) {
        return e.at;
      })
      .sort(function (a, b) {
        return a - b;
      });
    [0.75, 1.25, 1.75, 2.25].forEach(function (expected) {
      assert(
        liveTimes.some(function (t) {
          return closeTo(t, expected);
        }),
        "新速度拍列缺少 t=" + expected
      );
    });
    assert(
      !liveTimes.some(function (t) {
        return closeTo(t, 1.0);
      }),
      "已取消的旧拍点 t=1.0 不应仍有效"
    );

    // Halve the tempo instead: remaining half fraction takes 0.5 * 2s = 1s,
    // so the next beat lands at t=1.5.
    var slow = makeEngine([{ beats: 8, cue: false }], 60);
    slow.engine.play(0);
    advanceWithTicks(slow, 0.5);
    slow.engine.setBpm(30);
    advanceWithTicks(slow, 0.4); // reach t=0.9 so the 1.5 event is inside horizon
    var at15 = slow.backend.events.filter(function (e) {
      return closeTo(e.at, 1.5) && !e.cancelled;
    });
    assert(at15.length === 1, "降速到 30 后，下半拍应按 2s 拍长在 t=1.5 落拍");

    return "加倍：下一拍 0.75s（余半拍×0.5s）；减半：1.5s（余半拍×2s）；旧 t=1 拍点已取消";
  }

  // -------------------------------------------------------------------------
  // 3. 300ms foreground freeze.
  // -------------------------------------------------------------------------
  function testShortFreeze() {
    // Two steps of two beats at 120 BPM => 0.5s per beat.
    var rig = makeEngine(
      [
        { beats: 2, cue: false },
        { beats: 2, cue: false }
      ],
      120
    );
    rig.engine.play(0);
    advanceWithTicks(rig, 0.9); // run normally up to the freeze start t=0.9

    // The scheduler horizon (0.8s) must already cover everything through the
    // end of a 300ms freeze (t=1.2).
    var duringFreeze = [1.0];
    duringFreeze.forEach(function (t) {
      var ev = rig.backend.events.filter(function (e) {
        return closeTo(e.at, t);
      })[0];
      assert(ev, "卡顿前应已预排 t=" + t + " 的拍点");
      assert(ev.cancelled === false, "t=" + t + " 的预排拍点不应被取消");
    });
    var evOne = rig.backend.events.filter(function (e) {
      return closeTo(e.at, 1.0);
    })[0];
    assert(evOne.info.entry.stepIndex === 1, "t=1.0 应是第 2 步的正拍");

    // --- Foreground freezes for 300ms: no tick / no rAF, clock jumps. ---
    rig.backend.advance(0.3); // t=1.2

    // Audio thread kept playing the pre-scheduled t=1.0 event.  Main thread
    // now resumes: one tick + one state read must snap to the current step.
    rig.engine.tick();
    var state = rig.engine.getState();
    assert(state.stepIndex === 1, "恢复后应直接定位到第 2 步，而非逐步追赶");
    assert(state.beatInStep === 0, "t=1.2 时第 2 步正拍刚响过，应在其第 1 拍");
    assert(closeTo(state.frac, 0.4, 1e-9), "冻结恢复后的拍内比例应为 0.4");

    // No duplicate scheduling of the beat that already sounded during freeze.
    var atOne = rig.backend.events.filter(function (e) {
      return closeTo(e.at, 1.0);
    });
    assert(atOne.length === 1, "卡顿中响过的 t=1.0 拍点不能被重复补排");
    assert(atOne[0].cancelled === false, "卡顿中的拍点应照常奏响");

    // The full beat grid through the freeze is intact.
    [0, 0.5, 1.0].forEach(function (t) {
      var live = rig.backend.events.filter(function (e) {
        return closeTo(e.at, t) && !e.cancelled;
      });
      assert(live.length === 1, "卡顿窗口前后 t=" + t + " 应恰好响一次");
    });

    return "卡顿前已预排 t=1.0（第2步正拍）；冻结 300ms 期间照常响；恢复直接跳到第2步 0.4 处，无补响/重排";
  }

  // -------------------------------------------------------------------------
  // 4. Pause freezes; resume continues in place; pending points cancelled.
  // -------------------------------------------------------------------------
  function testPauseResume() {
    var rig = makeEngine([{ beats: 4, cue: false }], 60);
    rig.engine.play(0);
    advanceWithTicks(rig, 0.3); // old beat at t=1.0 is scheduled

    rig.backend.advance(0.2); // t=0.5
    rig.engine.pause();
    assert(rig.engine.playing === false, "暂停后应为停止播放状态");

    var oldOne = rig.backend.events.filter(function (e) {
      return closeTo(e.at, 1.0);
    })[0];
    assert(oldOne.cancelled === true, "暂停必须取消尚未响的旧拍点");

    var frozen = rig.engine.getState();
    assert(closeTo(frozen.frac, 0.5, 1e-9), "进度应冻结在半拍处");

    // Wall/audio time passes while paused; the frozen state must not move.
    rig.backend.advance(4.5); // t=5.0
    var stillFrozen = rig.engine.getState();
    assert(closeTo(stillFrozen.frac, 0.5, 1e-9), "暂停期间进度不得漂移");

    rig.engine.play(); // resume at t=5.0
    // Remaining half of the beat at 1s => next beat at t=5.5.
    var next = rig.backend.events.filter(function (e) {
      return closeTo(e.at, 5.5) && !e.cancelled;
    });
    assert(next.length === 1, "继续后应在 t=5.5 接上下一拍");
    var atFive = rig.backend.events.filter(function (e) {
      return closeTo(e.at, 5.0) && !e.cancelled;
    });
    assert(atFive.length === 0, "继续时不应重新触发已响过的本拍");

    rig.backend.advance(0.5); // t=5.5
    rig.engine.tick();
    var resumed = rig.engine.getState();
    assert(resumed.absBeat === 1, "t=5.5 后应到下一拍");
    assert(closeTo(resumed.frac, 0, 1e-9) || resumed.frac < 1e-9, "应落在新拍起点");

    return "暂停冻结 0.5 且取消 t=1 旧点；停 4.5s 不漂移；继续后 t=5.5 接拍，不重响本拍";
  }

  var CASES = [
    {
      id: "loop-entrance",
      name: "循环入场（含首步预告包到上一轮末拍）",
      run: testLoopEntrance
    },
    {
      id: "half-beat-tempo",
      name: "半拍改速（剩余比例按新速度）",
      run: testHalfBeatTempoChange
    },
    {
      id: "short-freeze",
      name: "短时卡顿 300ms（节拍不停，画面直追当前步）",
      run: testShortFreeze
    },
    {
      id: "pause-resume",
      name: "暂停/继续与旧拍点取消",
      run: testPauseResume
    }
  ];

  function runAll() {
    return CASES.map(function (testCase) {
      try {
        var detail = testCase.run();
        return {
          id: testCase.id,
          name: testCase.name,
          ok: true,
          detail: detail
        };
      } catch (err) {
        return {
          id: testCase.id,
          name: testCase.name,
          ok: false,
          detail: err && err.message ? err.message : String(err)
        };
      }
    });
  }

  return { runAll: runAll, CASES: CASES };
});
