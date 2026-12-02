"use strict";

const $ = id => document.getElementById(id);
const video = $("video");
const SpeechRecognition =
  window.SpeechRecognition || window.webkitSpeechRecognition;

const MESH_URL =
  "https://cdn.jsdelivr.net/npm/@mediapipe/face_mesh@0.4.1633559619/";

const TASKS = {
  smile: [
    "すごく<ruby>笑顔<rt>えがお</rt></ruby>で",
    "<ruby>口<rt>くち</rt></ruby>の はしを <ruby>上<rt>あ</rt></ruby>げてね"
  ],
  sad: [
    "かなしい<ruby>顔<rt>かお</rt></ruby>で",
    "<ruby>目<rt>め</rt></ruby>を <ruby>細<rt>ほそ</rt></ruby>めてね"
  ],
  surprise: [
    "たいへん びっくり！",
    "<ruby>目<rt>め</rt></ruby>を すこし <ruby>大<rt>おお</rt></ruby>きく<br>" +
    "または まゆげを <ruby>上<rt>あ</rt></ruby>げてね"
  ]
};

let state = "home";
let session = 0;
let round = 0;
let stream = null;
let recognition = null;
let audio = null;
let order = [];
let index = 0;
let baseline = null;
let samples = [];
let recent = [];
let neutralStart = null;
let previous = null;
let holdStart = null;
let needRelease = false;
let resultTimer = null;

function show(screen) {
  for (const name of ["home", "game", "done"]) {
    $(name).hidden = name !== screen;
  }
}

function status(text, style = "") {
  $("status").textContent = text;
  $("status").className = style;
}

function progress(seconds, full = false) {
  $("meter").value = full ? 2 : Math.min(1.999, seconds);
  $("meter").classList.toggle("full", full);
}

function shuffle(list) {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

function stopRecognition() {
  const current = recognition;
  recognition = null;
  if (current) {
    try { current.abort(); } catch (_) {}
  }
  $("retry").hidden = true;
}

function stopGame() {
  session++;
  clearTimeout(resultTimer);
  stopRecognition();
  stream?.getTracks().forEach(track => track.stop());
  stream = null;
  video.srcObject = null;
  $("confetti").replaceChildren();
}

function goHome(message = "") {
  stopGame();
  state = "home";
  $("error").textContent = message;
  show("home");
}

function showTask() {
  round++;
  const [prompt, hint] = TASKS[order[index]];
  $("count").textContent = `おだい ${index + 1} / ${order.length}`;
  $("prompt").innerHTML = prompt;
  $("hint").innerHTML = hint;
  $("word").classList.remove("red");
  $("retry").hidden = true;
  recent = [];
  holdStart = previous = null;
  needRelease = true;
  progress(0);
  status("おだいの かおを つくろう");
}

function medianMetrics(rows) {
  return rows[0].map((_, col) => {
    const sorted = rows.map(row => row[col]).sort((a, b) => a - b);
    const i = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[i] : (sorted[i - 1] + sorted[i]) / 2;
  });
}

function faceMetrics(points, width, height) {
  if (!points) return null;

  const ax = points[33].x * width;
  const ay = points[33].y * height;
  const dx = points[263].x * width - ax;
  const dy = points[263].y * height - ay;
  const scale = Math.hypot(dx, dy);
  if (scale < 25) return null;

  const ux = dx / scale, uy = dy / scale;
  function xy(i) {
    const x = points[i].x * width - ax;
    const y = points[i].y * height - ay;
    return [(x * ux + y * uy) / scale, (-x * uy + y * ux) / scale];
  }

  const y = i => xy(i)[1];
  function eye(a, b, c, d, e, f) {
    const span = Math.max(Math.abs(xy(a)[0] - xy(b)[0]), .01);
    return (Math.abs(y(c) - y(d)) + Math.abs(y(e) - y(f))) / (2 * span);
  }

  const left = eye(33, 133, 160, 144, 158, 153);
  const right = eye(362, 263, 385, 380, 387, 373);
  const brow = ((y(33) + y(133)) / 2 - y(105) +
                (y(362) + y(263)) / 2 - y(334)) / 2;
  const nose = y(2);

  return [
    nose - y(61), nose - y(291),
    Math.abs(xy(291)[0] - xy(61)[0]), left, right, brow
  ];
}

function faceMatches(task, current, base) {
  const [cl, cr, width, left, right, brow] = current;
  const [bcl, bcr, bwidth, bleft, bright, bbrow] = base;

  if (task === "smile") {
    const lift = (cl - bcl + cr - bcr) / 2;
    const wider = width / Math.max(bwidth, .01);
    return (lift >= .015 && wider >= 1.03) ||
           (lift >= .005 && wider >= 1.10);
  }

  const lr = left / Math.max(bleft, .01);
  const rr = right / Math.max(bright, .01);
  const average = (lr + rr) / 2;

  if (task === "sad") {
    return Math.min(lr, rr) >= .24 && average <= .83 &&
           Math.max(lr, rr) <= .93;
  }

  return (average >= 1.14 && Math.min(lr, rr) >= 1.02) ||
         (brow - bbrow >= .017 && Math.min(lr, rr) >= .80);
}

function updateFace(raw, now) {
  const fresh = previous !== null && now - previous <= 250;
  previous = raw ? now : null;

  if (state === "baseline") {
    if (!raw || !fresh) {
      samples = [];
      neutralStart = null;
    }
    if (!raw) {
      status("かおを カメラに むけてね");
      return;
    }

    status("まずは ふつうの かおで カメラを みてね");
    neutralStart ??= now;
    samples.push(raw);

    if (now - neutralStart >= 1000 && samples.length >= 8) {
      baseline = medianMetrics(samples);
      samples = [];
      recent = [];
      needRelease = true;
      state = "play";
    }
    return;
  }

  if (state !== "play") return;

  if (!raw || !fresh) {
    recent = [];
    holdStart = null;
    progress(0);
  }
  if (!raw) {
    status("かおを カメラに むけてね");
    return;
  }

  recent.push(raw);
  if (recent.length > 3) recent.shift();

  const match = faceMatches(order[index], medianMetrics(recent), baseline);

  if (needRelease) {
    if (!match) needRelease = false;
    status(needRelease ? "いちど ふつうの かおに もどそう" :
                         "おだいの かおを つくろう");
    return;
  }

  if (!match) {
    holdStart = null;
    progress(0);
    status("おだいの かおを つくろう");
    return;
  }

  holdStart ??= now;
  const held = (now - holdStart) / 1000;
  progress(held);
  status("そのかおを キープ！");

  if (held >= 2) {
    state = "red";
    $("word").classList.add("red");
    progress(2, true);
    status("マイクを じゅんび中…", "red");

    const token = session;
    const task = round;
    // 赤い表示を描画する機会を挟んでから、聞き取りを始める。
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (token === session && task === round && state === "red") listen();
    }));
  }
}

function isHaa(text) {
  const normalized = text.normalize("NFKC")
    .replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60))
    .replace(/[\s、。！？!?・]+/g, "")
    .replace(/[ぁー〜~]/g, "あ")
    .replace(/っ+$/, "");
  return /^はあ+$/.test(normalized);
}

function listen() {
  if (state !== "red" || recognition) return;

  $("retry").hidden = true;
  status("マイクを じゅんび中…", "red");

  const rec = new SpeechRecognition();
  recognition = rec;
  const token = session;
  const task = round;
  const active = () => recognition === rec && token === session &&
                       task === round && state === "red";

  rec.lang = "ja-JP";
  rec.continuous = false;
  rec.interimResults = false;
  rec.maxAlternatives = 3;
  let retryMessage = "ききとれませんでした。もういちど いってね";

  function retry() {
    if (!active()) return;
    stopRecognition();
    status(retryMessage, "red");
    $("retry").hidden = false;
  }

  rec.onaudiostart = () => {
    if (active()) status("いま！「はあ」と いってね。かおは ゆるめて OK", "red");
  };

  rec.onresult = event => {
    if (!active()) return;
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const result = event.results[i];
      if (!result.isFinal) continue;
      for (let j = 0; j < result.length; j++) {
        if (isHaa(result[j].transcript)) {
          correct();
          return;
        }
      }
    }
  };

  rec.onerror = event => {
    if (!active()) return;
    const messages = {
      "not-allowed": "マイクの許可を確認して、マイクのボタンを押してね",
      "service-not-allowed": "このブラウザでは音声認識を開始できません",
      "audio-capture": "マイクを使えません。接続や許可を確認してね",
      "network": "音声認識に接続できません。通信を確認してね"
    };
    retryMessage = messages[event.error] || retryMessage;
    retry();
  };

  rec.onend = retry;

  try {
    rec.start();
  } catch (error) {
    console.error(error);
    retryMessage = "マイクを開始できません。もういちど ボタンを押してね";
    retry();
  }
}

function playNotes(notes) {
  if (!audio || audio.state !== "running") return;
  let t = audio.currentTime;
  for (const [hz, duration] of notes) {
    const oscillator = audio.createOscillator();
    const gain = audio.createGain();
    oscillator.frequency.value = hz;
    gain.gain.setValueAtTime(0, t);
    gain.gain.linearRampToValueAtTime(.16, t + .01);
    gain.gain.exponentialRampToValueAtTime(.001, t + duration);
    oscillator.connect(gain).connect(audio.destination);
    oscillator.start(t);
    oscillator.stop(t + duration);
    t += duration;
  }
}

function confetti(count) {
  const colors = ["#f65597", "#4fbde5", "#ffca41", "#5ecd8f", "#ac7ef2"];
  const layer = $("confetti");
  layer.replaceChildren();

  for (let i = 0; i < count; i++) {
    const piece = document.createElement("i");
    piece.style.left = `${Math.random() * 100}%`;
    piece.style.background = colors[i % colors.length];
    piece.style.animationDelay = `${Math.random() * .35}s`;
    piece.style.setProperty("--duration", `${1.1 + Math.random() * 1.2}s`);
    piece.style.setProperty("--drift", `${Math.random() * 200 - 100}px`);
    piece.addEventListener("animationend", () => piece.remove(), { once: true });
    layer.append(piece);
  }
}

function correct() {
  state = "correct";
  stopRecognition();
  $("word").classList.remove("red");
  status("ピンポン！ せいかい！", "correct");
  playNotes([[659, .12], [880, .14], [1047, .32]]);
  confetti(120);

  const token = session;
  resultTimer = setTimeout(() => {
    if (token !== session) return;

    index++;
    if (index === order.length) {
      stopGame();
      state = "done";
      $("score").textContent = `${order.length} / ${order.length} CLEAR!`;
      show("done");
      confetti(280);
      playNotes([[523, .14], [659, .14], [784, .14], [1047, .55]]);
    } else {
      showTask();
      state = "play";
    }
  }, 1500);
}

async function detectFaces(token) {
  let mesh;
  let lastVideoTime = -1;
  let lastFrameAt = performance.now();

  try {
    mesh = new FaceMesh({ locateFile: file => MESH_URL + file });
    mesh.setOptions({
      maxNumFaces: 1,
      minDetectionConfidence: .55,
      minTrackingConfidence: .55
    });

    mesh.onResults(results => {
      if (token !== session || !["baseline", "play"].includes(state)) return;
      const points = results.multiFaceLandmarks?.[0];
      updateFace(faceMetrics(points, video.videoWidth, video.videoHeight),
                 performance.now());
    });

    while (token === session) {
      await new Promise(requestAnimationFrame);
      if (token !== session) break;

      if (!["baseline", "play"].includes(state)) {
        lastFrameAt = performance.now();
        continue;
      }

      if (video.readyState >= 2 && video.currentTime !== lastVideoTime) {
        lastVideoTime = video.currentTime;
        lastFrameAt = performance.now();
        await mesh.send({ image: video });
      } else if (performance.now() - lastFrameAt > 12000) {
        throw new Error("カメラ映像が止まりました。カメラの許可を確認してください。");
      }
    }
  } catch (error) {
    console.error(error);
    if (token === session) {
      goHome("カメラ映像を処理できませんでした。\nカメラの許可や通信状況を確認してください。");
    }
  } finally {
    try { await mesh?.close(); } catch (error) { console.warn(error); }
  }
}

async function start() {
  if (state !== "home") return;

  if (!navigator.mediaDevices?.getUserMedia) {
    goHome("カメラを使うには、HTTPSで公開したページをSafariで開いてください。");
    return;
  }
  if (!SpeechRecognition) {
    goHome("このブラウザでは音声認識を利用できません。iPadのSafariで開いてください。");
    return;
  }
  if (typeof window.FaceMesh !== "function") {
    goHome("顔認識ライブラリを読み込めませんでした。\n通信を確認してページを開き直してください。");
    return;
  }

  // iPadでは、効果音の再生準備をボタンのタップ中に行う。
  try {
    const Audio = window.AudioContext || window.webkitAudioContext;
    if (Audio) {
      audio ??= new Audio();
      audio.resume().catch(console.warn);
    }
  } catch (error) { console.warn(error); }

  const token = ++session;
  order = shuffle(Object.keys(TASKS));
  index = 0;
  baseline = neutralStart = null;
  samples = [];
  state = "prepare";
  show("game");
  showTask();
  status("カメラを じゅんび中…");

  try {
    const camera = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: "user" },
        width: { ideal: 640 },
        height: { ideal: 480 }
      },
      audio: false
    });

    if (token !== session) {
      camera.getTracks().forEach(track => track.stop());
      return;
    }

    stream = camera;
    video.srcObject = camera;
    await video.play();
    if (token !== session) return;

    state = "baseline";
    status("まずは ふつうの かおで カメラを みてね");
    detectFaces(token);
  } catch (error) {
    console.error(error);
    if (token === session) {
      goHome("カメラを開けませんでした。\nSafariのカメラ許可を確認してください。");
    }
  }
}

$("start").addEventListener("click", start);
$("retry").addEventListener("click", listen);
$("back").addEventListener("click", () => goHome());
$("again").addEventListener("click", () => goHome());
window.addEventListener("pagehide", () => goHome());
