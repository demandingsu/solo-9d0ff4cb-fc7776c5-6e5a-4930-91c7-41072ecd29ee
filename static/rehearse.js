/* Rehearsal page wiring: range/beat/cue inputs, transport, rendering,
 * the real 300ms freeze demo, and the in-page self-test panel.
 */
(function () {
  "use strict";

  var dataEl = document.getElementById("steps-data");
  var STEPS = JSON.parse(dataEl.textContent || "[]");
  var stepCount = STEPS.length;

  var startSel = document.getElementById("range-start");
  var endSel = document.getElementById("range-end");
  var table = document.getElementById("rehearse-table");
  var rows = Array.prototype.slice.call(table.querySelectorAll("tbody tr"));

  var playBtn = document.getElementById("play-btn");
  var pauseBtn = document.getElementById("pause-btn");
  var stopBtn = document.getElementById("stop-btn");
  var bpmInput = document.getElementById("bpm");
  var bpmRange = document.getElementById("bpm-range");
  var freezeBtn = document.getElementById("freeze-btn");
  var freezeStatus = document.getElementById("freeze-status");

  var nowStepNum = document.getElementById("now-step-num");
  var nowSection = document.getElementById("now-section");
  var nowPage = document.getElementById("now-page");
  var nowCopy = document.getElementById("now-copy");
  var nowBeat = document.getElementById("now-beat");
  var nowBeatTotal = document.getElementById("now-beat-total");
  var nowStatus = document.getElementById("now-status");
  var cueBadge = document.getElementById("cue-badge");
  var dotsEl = document.getElementById("beat-dots");
  var progressBar = document.getElementById("beat-progress");

  var selfTestBtn = document.getElementById("selftest-btn");
  var selfTestResults = document.getElementById("selftest-results");
  var selfTestSummary = document.getElementById("selftest-summary");

  var startIdx = 0;
  var endIdx = Math.max(0, stepCount - 1);
  var engine = null;
  var backend = null;
  var dotsSignature = "";

  // Exposed for browser automation / manual debugging.
  window.__rehearse = {
    STEPS: STEPS,
    get engine() {
      return engine;
    },
    getState: function () {
      return engine ? engine.getState() : null;
    },
    runSelfTests: function () {
      return window.RehearseSelfTest.runAll(window.BeatEngine);
    }
  };

  // -------------------------------------------------------------------------
  // range selectors
  // -------------------------------------------------------------------------

  function optionLabel(item) {
    return (
      "第 " +
      item.number +
      " 步 · 第 " +
      item.section +
      " 小节 · 第 " +
      item.page +
      " 页"
    );
  }

  STEPS.forEach(function (item, index) {
    var a = document.createElement("option");
    a.value = String(index);
    a.textContent = optionLabel(item);
    startSel.appendChild(a);
    var b = a.cloneNode(true);
    b.value = String(index);
    endSel.appendChild(b);
  });
  startSel.value = String(startIdx);
  endSel.value = String(endIdx);

  function rowForNumber(number) {
    return table.querySelector('tr[data-step="' + number + '"]');
  }

  function applyRangeClasses() {
    rows.forEach(function (row) {
      var num = parseInt(row.getAttribute("data-step"), 10);
      // STEPS are 1-based numbered but usually contiguous; map via index.
      var idx = STEPS.findIndex(function (s) {
        return s.number === num;
      });
      var inRange = idx >= startIdx && idx <= endIdx;
      row.classList.toggle("in-range", inRange);
      row.classList.toggle("out-range", !inRange);
    });
  }

  function currentBpm() {
    var v = parseInt(bpmInput.value, 10);
    if (!isFinite(v)) v = 96;
    return Math.min(300, Math.max(30, v));
  }

  function selectedEngineSteps() {
    var result = [];
    for (var i = startIdx; i <= endIdx; i += 1) {
      var item = STEPS[i];
      var beatsEl = table.querySelector('[data-beats="' + item.number + '"]');
      var cueEl = table.querySelector('[data-cue="' + item.number + '"]');
      var beats = parseInt(beatsEl.value, 10);
      if (!isFinite(beats) || beats < 1) beats = 4;
      beats = Math.min(32, Math.max(1, beats));
      result.push({ beats: beats, cue: !!(cueEl && cueEl.checked) });
    }
    return result;
  }

  function ensureEngine() {
    if (engine) return engine;
    backend = window.BeatEngine.createWebAudioBackend();
    engine = new window.BeatEngine({
      steps: selectedEngineSteps(),
      bpm: currentBpm(),
      backend: backend
    });
    engine.onUpdate = updateTransportButtons;
    return engine;
  }

  startSel.addEventListener("change", function () {
    startIdx = parseInt(startSel.value, 10);
    if (startIdx > endIdx) {
      endIdx = startIdx;
      endSel.value = String(endIdx);
    }
    applyRangeClasses();
    restartWithSelection();
  });

  endSel.addEventListener("change", function () {
    endIdx = parseInt(endSel.value, 10);
    if (endIdx < startIdx) {
      startIdx = endIdx;
      startSel.value = String(startIdx);
    }
    applyRangeClasses();
    restartWithSelection();
  });

  function restartWithSelection() {
    dotsSignature = "";
    if (engine) {
      engine.setSteps(selectedEngineSteps());
      engine.reset();
    }
    renderState();
  }

  // -------------------------------------------------------------------------
  // per-step beat counts / cue checkboxes
  // -------------------------------------------------------------------------

  table.addEventListener("change", function (event) {
    var beatsEl = event.target.closest ? event.target.closest("[data-beats]") : null;
    if (beatsEl) {
      var v = parseInt(beatsEl.value, 10);
      if (!isFinite(v) || v < 1) v = 4;
      beatsEl.value = String(Math.min(32, Math.max(1, v)));
    }
    updateCueTags();
    dotsSignature = "";
    if (engine) engine.updateSteps(selectedEngineSteps());
  });

  function updateCueTags() {
    rows.forEach(function (row) {
      var box = row.querySelector("[data-cue]");
      var tag = row.querySelector(".cue-tag");
      if (box && tag) tag.hidden = !box.checked;
      row.classList.toggle("cue-row", !!(box && box.checked));
    });
  }
  updateCueTags();
  applyRangeClasses();

  // -------------------------------------------------------------------------
  // transport
  // -------------------------------------------------------------------------

  function updateTransportButtons() {
    var playing = !!(engine && engine.playing);
    var paused = !!(engine && engine.paused);
    playBtn.disabled = playing;
    pauseBtn.disabled = !playing;
    stopBtn.disabled = !(playing || paused);
    playBtn.textContent = paused ? "▶ 继续" : "▶ 播放";
    nowStatus.setAttribute("data-state", playing ? "playing" : paused ? "paused" : "idle");
    nowStatus.textContent = playing ? "循环播放中" : paused ? "已暂停（进度冻结）" : "未播放";
  }

  playBtn.addEventListener("click", function () {
    var eng = ensureEngine();
    var done = function () {
      eng.play();
      updateTransportButtons();
    };
    if (backend && backend.unlock) {
      backend.unlock().then(done, done);
    } else {
      done();
    }
  });

  pauseBtn.addEventListener("click", function () {
    if (engine) engine.pause();
    updateTransportButtons();
  });

  stopBtn.addEventListener("click", function () {
    if (engine) engine.reset();
    updateTransportButtons();
  });

  function onBpmChange() {
    var v = currentBpm();
    bpmInput.value = String(v);
    bpmRange.value = String(Math.min(240, Math.max(40, v)));
    if (engine) engine.setBpm(v);
  }
  bpmInput.addEventListener("change", onBpmChange);
  bpmRange.addEventListener("input", function () {
    var v = parseInt(bpmRange.value, 10);
    bpmInput.value = String(v);
    if (engine) engine.setBpm(v);
  });

  // Real main-thread freeze for the manual/observed 300ms check.  The
  // Web Audio scheduler has ~0.8s of events queued, so sound continues.
  freezeBtn.addEventListener("click", function () {
    if (!engine || !engine.playing) {
      freezeStatus.textContent = "请先点播放，再模拟卡顿。";
      return;
    }
    freezeBtn.disabled = true;
    freezeStatus.textContent = "前台卡住 300ms 中……（节拍声应继续）";
    // Let the status text paint before blocking the main thread.
    setTimeout(function () {
      var start = performance.now();
      while (performance.now() - start < 300) {
        /* busy block: no rAF / interval can run */
      }
      freezeBtn.disabled = false;
      freezeStatus.textContent = "已恢复：画面按音频时钟直接对齐当前步骤。";
      renderState();
    }, 80);
  });

  // -------------------------------------------------------------------------
  // rendering
  // -------------------------------------------------------------------------

  function buildDots(stepIndex, beatCount, beatMap) {
    var start = beatMap ? beatMap.starts[stepIndex] : 0;
    // Hash the actual cue bits shown on these dots: a cue marker belongs to the
    // beat *before* a cued step, so it depends on the neighbouring step too.
    var cueBits = "";
    if (beatMap) {
      for (var k = 0; k < beatCount; k += 1) {
        cueBits += beatMap.entries[start + k].cue ? "1" : "0";
      }
    }
    var sig = startIdx + ":" + stepIndex + ":" + beatCount + ":" + cueBits;
    if (sig === dotsSignature) return;
    dotsSignature = sig;
    dotsEl.innerHTML = "";

    for (var b = 0; b < beatCount; b += 1) {
      var dot = document.createElement("span");
      dot.className = "dot";
      dot.setAttribute("data-testid", "beat-dot");
      dot.textContent = String(b + 1);
      var mapEntry = beatMap ? beatMap.entries[start + b] : null;
      if (mapEntry && mapEntry.cue) {
        dot.classList.add("cue-point");
        dot.title = "这一拍是入场预告音";
      }
      dotsEl.appendChild(dot);
    }
    nowBeatTotal.textContent = String(beatCount);
  }

  function renderState() {
    var state = engine ? engine.getState() : null;
    var stepIndex = state ? state.stepIndex : 0;
    var beatInStep = state ? state.beatInStep : 0;
    var frac = state ? state.frac : 0;
    var entry = state ? state.entry : null;
    var beatCount = entry ? entry.beatCountInStep : 4;

    var globalIndex = startIdx + stepIndex;
    if (globalIndex < startIdx) globalIndex = startIdx;
    if (globalIndex > endIdx) globalIndex = endIdx;
    var item = STEPS[globalIndex] || STEPS[0];

    nowStepNum.textContent = String(item.number);
    nowSection.textContent = String(item.section);
    nowPage.textContent = String(item.page);
    nowCopy.textContent = item.copy ? "用本：" + item.copy : "";
    nowBeat.textContent = String(beatInStep + 1);

    buildDots(stepIndex, beatCount, engine ? engine.beatMap : null);

    var dotNodes = dotsEl.querySelectorAll(".dot");
    dotNodes.forEach(function (dot, i) {
      dot.classList.toggle("current", i === beatInStep);
      dot.classList.toggle("passed", i < beatInStep);
      if (i === beatInStep && entry && entry.cue) dot.classList.add("cue");
      else dot.classList.remove("cue");
    });

    var within = (beatInStep + frac) / Math.max(1, beatCount);
    progressBar.style.width = (within * 100).toFixed(2) + "%";

    cueBadge.hidden = !(entry && entry.cue && state && state.playing);

    rows.forEach(function (row) {
      row.classList.toggle("active", row.getAttribute("data-step") === String(item.number));
    });

    updateTransportButtons();
  }

  // rAF both nudges the scheduler (immediate catch-up after a freeze) and
  // renders from the audio clock, so missed frames collapse to one state.
  function frame() {
    if (engine) {
      engine.tick();
      renderState();
    }
    requestAnimationFrame(frame);
  }

  // -------------------------------------------------------------------------
  // self-test panel
  // -------------------------------------------------------------------------

  function renderSelfTestResults(results) {
    selfTestResults.innerHTML = "";
    var passed = results.filter(function (r) {
      return r.ok;
    }).length;
    results.forEach(function (r) {
      var li = document.createElement("li");
      li.className = "selftest-row " + (r.ok ? "ok" : "bad");
      li.setAttribute("data-case", r.id);
      li.setAttribute("data-ok", r.ok ? "1" : "0");
      li.innerHTML =
        '<span class="st-badge">' + (r.ok ? "✓ 通过" : "✗ 失败") + "</span>" +
        '<span class="st-name"></span>' +
        '<span class="st-detail"></span>';
      li.querySelector(".st-name").textContent = r.name;
      li.querySelector(".st-detail").textContent = r.detail;
      selfTestResults.appendChild(li);
    });
    selfTestSummary.textContent = passed + "/" + results.length + " 项自测通过";
    selfTestSummary.className = passed === results.length ? "all-ok" : "has-fail";
    selfTestSummary.setAttribute("data-passed", String(passed));
    selfTestSummary.setAttribute("data-total", String(results.length));
    return passed;
  }

  function runSelfTests() {
    var results = window.RehearseSelfTest.runAll(window.BeatEngine);
    var passed = renderSelfTestResults(results);
    window.__selftestResults = results;
    return { passed: passed, total: results.length, results: results };
  }
  window.__runSelfTests = runSelfTests;

  selfTestBtn.addEventListener("click", runSelfTests);

  // Run once on load so the panel already shows the verified scenarios;
  // ?selftest=1 behaves the same and is kept as an explicit automation hook.
  runSelfTests();
  if (/[?&]selftest=1\b/.test(window.location.search)) {
    window.addEventListener("load", runSelfTests);
  }

  // Initial paint.
  applyRangeClasses();
  renderState();
  requestAnimationFrame(frame);
})();
