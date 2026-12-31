(function() {
  const MY_ID = "p_" + Math.random().toString(36).slice(2, 8);
  const IS_LAN = (location.port === "8096");
  let netMode = IS_LAN ? "lan" : "solo";
  let remotePlayers = {};
  let clients = [], roomTopic = "", isHost = false, lobbyTimer = null, helloIv = null, started = false;

  function injectUI() {
    const startBtn = document.querySelector('button[onclick*="startQuadGame"]');
    if (!startBtn) return;
    const box = document.createElement("div");
    box.style.cssText = "margin-top:10px; display:flex; flex-direction:column; align-items:center; gap:6px;";
    box.innerHTML = `
      <div style="display:flex; gap:8px; align-items:center;">
        <button id="mp-online-btn" style="background:linear-gradient(90deg,#2563eb,#38bdf8); color:#fff; border:none; font-size:16px; font-weight:800; padding:10px 22px; border-radius:14px; cursor:pointer;">
          ${IS_LAN ? "📡 Wi-Fi игра вдвоём активна!" : "🌐 Онлайн-гонка (2–4 игрока)"}
        </button>
        <button id="mp-cancel-btn" style="display:none; background:#ef4444; color:#fff; border:none; font-size:14px; font-weight:800; padding:10px 14px; border-radius:14px; cursor:pointer;">✕ Отмена</button>
      </div>
      <div id="mp-status" style="font-size:13px; font-weight:700; color:#fde047; min-height:18px; text-align:center;">
        ${IS_LAN ? "Откройте этот же адрес на планшете и нажмите «Поехали!»" : ""}
      </div>
    `;
    startBtn.parentNode.insertBefore(box, startBtn.nextSibling);
    if (!IS_LAN) {
      document.getElementById("mp-online-btn").onclick = startOnlineMatchmaking;
      document.getElementById("mp-cancel-btn").onclick = cancelMatchmaking;
    }
  }

  function setStatus(txt) {
    const el = document.getElementById("mp-status");
    if (el) el.textContent = txt;
  }

  function cancelMatchmaking() {
    if (lobbyTimer) clearInterval(lobbyTimer);
    if (helloIv) clearInterval(helloIv);
    clients.forEach(c => { try { c.end(true); } catch (e) {} });
    clients = []; netMode = "solo"; started = false; remotePlayers = {};
    const btn = document.getElementById("mp-online-btn");
    const cBtn = document.getElementById("mp-cancel-btn");
    if (btn) btn.disabled = false;
    if (cBtn) cBtn.style.display = "none";
    setStatus("");
  }

  function pubAll(topic, obj) {
    const str = JSON.stringify(obj);
    clients.forEach(c => { if (c && c.connected) c.publish(topic, str); });
  }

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
  function loadMqtt(cb) {
    if (window.mqtt) return cb();
    const s = document.createElement("script");
    s.src = "https://cdn." + "jsdelivr.net" + "/npm/mqtt@5.10.1/" + "dist/mqtt.min.js";
    s.onload = cb;
    s.onerror = () => {
      setStatus("⚠️ Ошибка загрузки сети. Проверьте интернет.");
      setTimeout(cancelMatchmaking, 2500);
    };
    document.head.appendChild(s);
  }

  function startOnlineMatchmaking() {
    const btn = document.getElementById("mp-online-btn");
    const cBtn = document.getElementById("mp-cancel-btn");
    if (btn) btn.disabled = true;
    if (cBtn) cBtn.style.display = "inline-block";
    netMode = "online"; started = false; remotePlayers = {};
    setStatus("⏳ Подключаемся к серверам поиска игроков...");

    loadMqtt(() => {
      const BROKERS = [
        "wss://broker." + "hivemq.com" + ":8884/mqtt",
        "wss://test." + "mosquitto.org" + ":8081/mqtt",
        "wss://broker." + "emqx.io" + ":8084/mqtt"
      ];
      const lobbyTopic = "misha_quad3d/global_lobby_v4";
      const peers = new Map();
      peers.set(MY_ID, Date.now());
      let countdown = null, connectedAny = false;

      BROKERS.forEach((url, idx) => {
        const c = window.mqtt.connect(url, { clientId: "misha_" + MY_ID + "_" + idx, connectTimeout: 8000 });
        clients.push(c);

        c.on("connect", () => {
          c.subscribe(lobbyTopic);
          if (roomTopic) c.subscribe(roomTopic);
          if (!connectedAny) {
            connectedAny = true;
            setStatus("🟢 В очереди (1/4). Ждём соперников...");
          }
          c.publish(lobbyTopic, JSON.stringify({ type: "hello", id: MY_ID }));
        });

        c.on("message", (topic, raw) => {
          let msg;
          try { msg = JSON.parse(raw.toString()); } catch (e) { return; }
          if (!msg || msg.id === MY_ID) return;

          if (topic === lobbyTopic && !started) {
            if (msg.type === "hello") {
              if (peers.size < 4 || peers.has(msg.id)) peers.set(msg.id, Date.now());
              const sorted = Array.from(peers.keys()).sort();
              isHost = (sorted[0] === MY_ID);

              if (peers.size >= 2 && countdown === null) {
                countdown = 5;
                lobbyTimer = setInterval(() => {
                  countdown--;
                  if (countdown <= 0) {
                    clearInterval(lobbyTimer);
                    if (isHost) {
                      const rId = "misha_quad3d/race_" + sorted.join("_");
                      pubAll(lobbyTopic, { type: "go", id: MY_ID, room: rId, players: sorted });
                      enterRaceRoom(rId, sorted);
                    }
                  } else {
                    setStatus(`🟢 Игроков: ${peers.size}/4! Старт через ${countdown}с...`);
                  }
                }, 1000);
              }
              if (peers.size >= 4 && isHost) {
                clearInterval(lobbyTimer);
                const rId = "misha_quad3d/race_" + sorted.join("_");
                pubAll(lobbyTopic, { type: "go", id: MY_ID, room: rId, players: sorted });
                enterRaceRoom(rId, sorted);
              } else if (countdown !== null) {
                setStatus(`🟢 Игроков: ${peers.size}/4! Старт через ${countdown}с...`);
              }
            } else if (msg.type === "go" && Array.isArray(msg.players) && msg.players.includes(MY_ID)) {
              enterRaceRoom(msg.room, msg.players);
            }
          } else if (topic === roomTopic && msg.type === "pos") {
            msg.lastSeen = Date.now();
            remotePlayers[msg.id] = msg;
          }
        });
      });

      helloIv = setInterval(() => {
        if (!started) pubAll(lobbyTopic, { type: "hello", id: MY_ID });
      }, 1000);

      const cleanIv = setInterval(() => {
        if (started) { clearInterval(cleanIv); return; }
        const now = Date.now();
        let changed = false;
        peers.forEach((ts, id) => {
          if (id !== MY_ID && now - ts > 6000) { peers.delete(id); changed = true; }
        });
        if (changed && peers.size < 2 && countdown !== null) {
          clearInterval(lobbyTimer); lobbyTimer = null; countdown = null;
          setStatus("🟢 Соперник вышел (1/4). Ждём нового игрока...");
        }
      }, 1000);
    });
  }

  function enterRaceRoom(rId, playersList) {
    if (started) return;
    started = true;
    if (lobbyTimer) clearInterval(lobbyTimer);
    if (helloIv) clearInterval(helloIv);
    roomTopic = rId;
    clients.forEach(c => { if (c && c.connected) c.subscribe(roomTopic); });
    const cBtn = document.getElementById("mp-cancel-btn");
    if (cBtn) cBtn.style.display = "none";
    setStatus(`🏁 Гонка на ${playersList.length} игроков! Поехали!`);
    if (typeof startQuadGame === "function") startQuadGame();
  }

  setInterval(() => {
    if (netMode === "online" && started && typeof quadGroup !== "undefined" && typeof gameState !== "undefined" && gameState === "play") {
      pubAll(roomTopic, {
        type: "pos",
        id: MY_ID,
        x: +quadGroup.position.x.toFixed(2),
        y: +quadGroup.position.y.toFixed(2),
        z: +quadGroup.position.z.toFixed(2),
        ry: +quadGroup.rotation.y.toFixed(3)
      });
    }
  }, 50);

  function syncRemoteRivals() {
    requestAnimationFrame(syncRemoteRivals);
    if (typeof bots === "undefined" || !bots.length || typeof gameState === "undefined" || gameState !== "play") return;
    const now = Date.now();
    const ids = Object.keys(remotePlayers).filter(id => !remotePlayers[id].lastSeen || (now - remotePlayers[id].lastSeen < 4500));

    for (let i = 0; i < bots.length; i++) {
      const bm = bots[i].mesh;
      if (!bm) continue;
      if (i < ids.length) {
        const rp = remotePlayers[ids[i]];
        bm.visible = true;
        bm.position.x += (rp.x - bm.position.x) * 0.35;
        bm.position.y += (rp.y - bm.position.y) * 0.35;
        bm.position.z += (rp.z - bm.position.z) * 0.35;
        bm.rotation.y = rp.ry;
        bots[i].curSpd = 0;
      } else if (netMode === "online" || (netMode === "lan" && ids.length > 0)) {
        bm.visible = false;
        bm.position.z = 9999;
        bots[i].curSpd = 0;
      }
    }
  }

  window.addEventListener("DOMContentLoaded", () => {
    injectUI();
    if (IS_LAN) startLanLoop();
    syncRemoteRivals();
  });
})();