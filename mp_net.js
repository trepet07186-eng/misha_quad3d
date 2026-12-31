(function() {
  const MY_ID = "p_" + Math.random().toString(36).slice(2, 8);
  const IS_LAN = (location.port === "8096");
  let netMode = IS_LAN ? "lan" : "solo"; // solo | lan | online
  let remotePlayers = {}; // id -> {x, y, z, ry, name}
  let peer = null, conns = [], isHost = false, lobbyTimer = null;

  function injectUI() {
    const startBtn = document.querySelector('button[onclick*="startQuadGame"]');
    if (!startBtn) return;
    const box = document.createElement("div");
    box.style.cssText = "margin-top:10px; display:flex; flex-direction:column; align-items:center; gap:6px;";
    box.innerHTML = `
      <button id="mp-online-btn" style="background:linear-gradient(90deg,#2563eb,#38bdf8); color:#fff; border:none; font-size:16px; font-weight:800; padding:10px 26px; border-radius:14px; cursor:pointer;">
        ${IS_LAN ? "📡 Wi-Fi игра вдвоём активна!" : "🌐 Онлайн-гонка (очередь до 4 игроков)"}
      </button>
      <div id="mp-status" style="font-size:13px; font-weight:700; color:#fde047; min-height:18px;">
        ${IS_LAN ? "Откройте этот же адрес на планшете и нажмите «Поехали!»" : ""}
      </div>
    `;
    startBtn.parentNode.insertBefore(box, startBtn.nextSibling);
    if (!IS_LAN) {
      document.getElementById("mp-online-btn").onclick = startOnlineMatchmaking;
    }
  }

  function setStatus(txt) {
    const el = document.getElementById("mp-status");
    if (el) el.textContent = txt;
  }

  // --- РЕЖИМ А: ЛОКАЛЬНЫЙ WI-FI (/sync) ---
  function startLanLoop() {
    setInterval(() => {
      if (typeof quadGroup !== "undefined" && typeof gameState !== "undefined" && gameState === "play") {
        const payload = {
          id: MY_ID,
          x: +quadGroup.position.x.toFixed(2),
          y: +quadGroup.position.y.toFixed(2),
          z: +quadGroup.position.z.toFixed(2),
          ry: +quadGroup.rotation.y.toFixed(3)
        };
        fetch("/sync", { method: "POST", body: JSON.stringify(payload) }).catch(() => {});
      }
      fetch("/sync").then(r => r.json()).then(all => {
        const others = {};
        Object.keys(all).forEach(k => { if (k !== MY_ID) others[k] = all[k]; });
        remotePlayers = others;
        const cnt = Object.keys(others).length;
        if (cnt > 0) setStatus("📡 Подключено игроков по Wi-Fi: " + (cnt + 1));
      }).catch(() => {});
    }, 50);
  }
  // --- РЕЖИМ Б: ОНЛАЙН ДО 4 ИГРОКОВ (PeerJS очередь) ---
  function loadPeerJS(cb) {
    if (window.Peer) return cb();
    const s = document.createElement("script");
    s.src = "https://unpkg.com" + "/peerjs@1.5.4/" + "dist/peerjs.min.js";
    s.onload = cb;
    s.onerror = () => setStatus("Ошибка сети: не удалось загрузить PeerJS");
    document.head.appendChild(s);
  }

  function startOnlineMatchmaking() {
    const btn = document.getElementById("mp-online-btn");
    if (btn) btn.disabled = true;
    netMode = "online";
    setStatus("⏳ Поиск свободной комнаты в очереди...");
    loadPeerJS(() => tryJoinRoom(1));
  }

  function tryJoinRoom(roomNum) {
    if (roomNum > 5) {
      setStatus("Все комнаты заполнены, создаём новую...");
      roomNum = Math.floor(Math.random() * 900) + 100;
    }
    const hostId = "misha-quad-lobby-v1-" + roomNum;
    const p = new Peer(hostId);
    let settled = false;

    p.on("open", () => {
      // Мы стали хостом комнаты! Ждём до 3 соперников (всего 4 игрока)
      settled = true;
      peer = p; isHost = true; conns = [];
      let waitSec = 12;
      setStatus(`🟢 Вы в очереди (1/4). Ждём соперников: ${waitSec}с...`);

      peer.on("connection", conn => {
        if (conns.length >= 3) { conn.close(); return; }
        conns.push(conn);
        setupConn(conn);
        const total = conns.length + 1;
        setStatus(`🟢 Игроков в комнате: ${total}/4. Старт скоро...`);
        broadcast({ type: "lobby", count: total });
        if (total >= 4) launchOnlineRace();
      });

      lobbyTimer = setInterval(() => {
        waitSec--;
        const total = conns.length + 1;
        if (waitSec <= 0) {
          clearInterval(lobbyTimer);
          if (total >= 2) launchOnlineRace();
          else {
            setStatus("Соперников пока нет — стартуем с ботами!");
            setTimeout(() => { if (typeof startQuadGame === "function") startQuadGame(); }, 800);
          }
        } else {
          setStatus(`🟢 Игроков в очереди: ${total}/4. Старт через ${waitSec}с...`);
        }
      }, 1000);
    });

    p.on("error", err => {
      if (settled) return;
      p.destroy();
      // Комната уже создана другим игроком -> подключаемся как гость!
      const guest = new Peer();
      guest.on("open", () => {
        const conn = guest.connect(hostId);
        let joined = false;
        conn.on("open", () => {
          joined = true; peer = guest; isHost = false; conns = [conn];
          setupConn(conn);
          setStatus("🟡 Подключились к комнате! Ждём старт гонки...");
        });
        setTimeout(() => { if (!joined) { guest.destroy(); tryJoinRoom(roomNum + 1); } }, 2500);
      });
    });
  }

  function setupConn(conn) {
    conn.on("data", msg => {
      if (!msg || !msg.type) return;
      if (msg.type === "lobby") {
        setStatus(`🟡 Игроков в комнате: ${msg.count}/4. Ждём старт...`);
      } else if (msg.type === "start") {
        if (typeof startQuadGame === "function") startQuadGame();
      } else if (msg.type === "pos") {
        remotePlayers[msg.id] = msg;
        if (isHost) broadcast(msg, conn); // ретрансляция остальным участникам
      }
    });
    conn.on("close", () => { delete remotePlayers[conn.peer]; });
  }

  function broadcast(data, exceptConn) {
    conns.forEach(c => { if (c !== exceptConn && c.open) c.send(data); });
  }

  function launchOnlineRace() {
    if (lobbyTimer) clearInterval(lobbyTimer);
    broadcast({ type: "start" });
    if (typeof startQuadGame === "function") startQuadGame();
  }

  // Отправка своих координат в онлайн-режиме (20 раз/сек)
  setInterval(() => {
    if (netMode === "online" && conns.length > 0 && typeof quadGroup !== "undefined" && typeof gameState !== "undefined" && gameState === "play") {
      broadcast({
        type: "pos",
        id: MY_ID,
        x: +quadGroup.position.x.toFixed(2),
        y: +quadGroup.position.y.toFixed(2),
        z: +quadGroup.position.z.toFixed(2),
        ry: +quadGroup.rotation.y.toFixed(3)
      });
    }
  }, 50);

  // --- ПОДМЕНА БОТОВ НА ЖИВЫХ ИГРОКОВ НА ТРАССЕ ---
  function syncRemoteRivals() {
    requestAnimationFrame(syncRemoteRivals);
    if (typeof bots === "undefined" || !bots.length || typeof gameState === "undefined" || gameState !== "play") return;
    const ids = Object.keys(remotePlayers);
    for (let i = 0; i < ids.length && i < bots.length; i++) {
      const rp = remotePlayers[ids[i]];
      const bm = bots[i].mesh;
      if (!bm || !rp) continue;
      // Плавная интерполяция позиции живого соперника поверх ИИ бота
      bm.position.x += (rp.x - bm.position.x) * 0.35;
      bm.position.y += (rp.y - bm.position.y) * 0.35;
      bm.position.z += (rp.z - bm.position.z) * 0.35;
      bm.rotation.y = rp.ry;
      bots[i].curSpd = 0;
    }
  }

  window.addEventListener("DOMContentLoaded", () => {
    injectUI();
    if (IS_LAN) startLanLoop();
    syncRemoteRivals();
  });
})();