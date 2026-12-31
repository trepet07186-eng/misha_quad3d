(function() {
  const MY_ID = "p_" + Math.random().toString(36).slice(2, 8);
  const IS_LAN = (location.port === "8096");
  let netMode = IS_LAN ? "lan" : "solo";
  let remotePlayers = {};
  let mqttClient = null, roomTopic = "", isHost = false, lobbyTimer = null, started = false;

  function injectUI() {
    const startBtn = document.querySelector('button[onclick*="startQuadGame"]');
    if (!startBtn) return;
    const box = document.createElement("div");
    box.style.cssText = "margin-top:10px; display:flex; flex-direction:column; align-items:center; gap:6px;";
    box.innerHTML = `
      <button id="mp-online-btn" style="background:linear-gradient(90deg,#2563eb,#38bdf8); color:#fff; border:none; font-size:16px; font-weight:800; padding:10px 26px; border-radius:14px; cursor:pointer;">
        ${IS_LAN ? "📡 Wi-Fi игра вдвоём активна!" : "🌐 Онлайн-гонка (очередь до 4 игроков)"}
      </button>
      <div id="mp-status" style="font-size:13px; font-weight:700; color:#fde047; min-height:18px; text-align:center;">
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
        fetch("/sync", {
          method: "POST",
          body: JSON.stringify({
            id: MY_ID,
            x: +quadGroup.position.x.toFixed(2),
            y: +quadGroup.position.y.toFixed(2),
            z: +quadGroup.position.z.toFixed(2),
            ry: +quadGroup.rotation.y.toFixed(3)
          })
        }).catch(() => {});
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
  // --- РЕЖИМ Б: ОНЛАЙН ДО 4 ИГРОКОВ (MQTT WebSocket очередь) ---
  function loadMqtt(cb) {
    if (window.mqtt) return cb();
    const s = document.createElement("script");
    s.src = "https://cdn." + "jsdelivr.net" + "/npm/mqtt@5.10.1/" + "dist/mqtt.min.js";
    s.onload = cb;
    s.onerror = () => {
      setStatus("⚠️ Нет связи с сервером — запускаем гонку с ботами!");
      setTimeout(() => { if (typeof startQuadGame === "function") startQuadGame(); }, 900);
    };
    document.head.appendChild(s);
  }

  function startOnlineMatchmaking() {
    const btn = document.getElementById("mp-online-btn");
    if (btn) btn.disabled = true;
    netMode = "online"; started = false; remotePlayers = {};
    setStatus("⏳ Подключаемся к серверу гонок...");

    loadMqtt(() => {
      const url = "wss://broker.emqx.io" + ":8084/mqtt";
      mqttClient = window.mqtt.connect(url, { clientId: "misha_" + MY_ID, connectTimeout: 5000 });

      const connGuard = setTimeout(() => {
        if (!mqttClient || !mqttClient.connected) {
          setStatus("⚠️ Сервер перегружен — стартуем заезд с ботами!");
          setTimeout(() => { if (typeof startQuadGame === "function") startQuadGame(); }, 800);
        }
      }, 6000);

      mqttClient.on("connect", () => {
        clearTimeout(connGuard);
        // Общий канал поиска очереди (10-секундные слоты комнат)
        const slot = Math.floor(Date.now() / 15000);
        roomTopic = "misha_quad3d/race_v2/slot_" + slot;
        mqttClient.subscribe(roomTopic);

        let waitSec = 10;
        const peers = new Set([MY_ID]);
        setStatus(`🟢 В очереди (1/4). Ждём соперников: ${waitSec}с...`);

        const sendHello = () => {
          if (mqttClient && mqttClient.connected) {
            mqttClient.publish(roomTopic, JSON.stringify({ type: "hello", id: MY_ID, ts: Date.now() }));
          }
        };
        sendHello();
        const helloIv = setInterval(() => { if (!started) sendHello(); else clearInterval(helloIv); }, 1000);

        mqttClient.on("message", (topic, raw) => {
          if (topic !== roomTopic) return;
          let msg;
          try { msg = JSON.parse(raw.toString()); } catch (e) { return; }
          if (!msg || msg.id === MY_ID) return;

          if (msg.type === "hello" && !started) {
            if (peers.size < 4) peers.add(msg.id);
            const sorted = Array.from(peers).sort();
            isHost = (sorted[0] === MY_ID);
            setStatus(`🟢 Найдено игроков: ${peers.size}/4. Старт через ${waitSec}с...`);
            if (peers.size >= 4 && isHost) launchRace();
          } else if (msg.type === "start" && !started) {
            launchRace(true);
          } else if (msg.type === "pos") {
            msg.lastSeen = Date.now();
            remotePlayers[msg.id] = msg;
          }
        });

        lobbyTimer = setInterval(() => {
          waitSec--;
          if (waitSec <= 0) {
            clearInterval(lobbyTimer);
            launchRace();
          } else if (!started) {
            setStatus(`🟢 В очереди (${peers.size}/4). Старт через ${waitSec}с...`);
          }
        }, 1000);
      });
    });
  }

  function launchRace(fromRemote) {
    if (started) return;
    started = true;
    if (lobbyTimer) clearInterval(lobbyTimer);
    if (!fromRemote && mqttClient && mqttClient.connected) {
      mqttClient.publish(roomTopic, JSON.stringify({ type: "start", id: MY_ID }));
    }
    setStatus("🏁 Поехали!");
    if (typeof startQuadGame === "function") startQuadGame();
  }

  // Отправка координат в онлайн-режиме (20 раз/сек)
  setInterval(() => {
    if (netMode === "online" && started && mqttClient && mqttClient.connected && typeof quadGroup !== "undefined" && typeof gameState !== "undefined" && gameState === "play") {
      mqttClient.publish(roomTopic, JSON.stringify({
        type: "pos",
        id: MY_ID,
        x: +quadGroup.position.x.toFixed(2),
        y: +quadGroup.position.y.toFixed(2),
        z: +quadGroup.position.z.toFixed(2),
        ry: +quadGroup.rotation.y.toFixed(3)
      }));
    }
  }, 50);

  // --- ПОДМЕНА БОТОВ НА ЖИВЫХ ИГРОКОВ НА ТРАССЕ ---
  function syncRemoteRivals() {
    requestAnimationFrame(syncRemoteRivals);
    if (typeof bots === "undefined" || !bots.length || typeof gameState === "undefined" || gameState !== "play") return;
    const now = Date.now();
    const ids = Object.keys(remotePlayers).filter(id => !remotePlayers[id].lastSeen || (now - remotePlayers[id].lastSeen < 4000));
    for (let i = 0; i < ids.length && i < bots.length; i++) {
      const rp = remotePlayers[ids[i]];
      const bm = bots[i].mesh;
      if (!bm || !rp) continue;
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