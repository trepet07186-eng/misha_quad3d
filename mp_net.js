(function() {
  const MY_ID = "p_" + Math.random().toString(36).slice(2, 7);
  const IS_LAN = (location.port === "8096");
  let netMode = IS_LAN ? "lan" : "solo";
  let remotePlayers = {};
  let wsList = [], roomSubj = "misha_quad3d.lobby_v6", isHost = false, lobbyTimer = null, helloIv = null, started = false;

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
    wsList.forEach(w => { try { w.close(); } catch (e) {} });
    wsList = []; netMode = "solo"; started = false; remotePlayers = {};
    const btn = document.getElementById("mp-online-btn");
    const cBtn = document.getElementById("mp-cancel-btn");
    if (btn) btn.disabled = false;
    if (cBtn) cBtn.style.display = "none";
    setStatus("");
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
  // Прямой лёгкий NATS-протокол поверх стандартного WebSocket (без внешних библиотек!)
  function connectNats(url, tag, onReady, onMsg) {
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    let buf = "";

    ws.onopen = () => {
      ws.send('CONNECT {"verbose":false,"pedantic":false}\r\n');
      ws.send("SUB misha_quad3d.* 1\r\n");
      onReady(ws, tag);
    };

    ws.onmessage = (ev) => {
      const chunk = typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data);
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\r\n")) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (line.startsWith("PING")) {
          ws.send("PONG\r\n");
        } else if (line.startsWith("MSG ")) {
          const parts = line.split(" ");
          const subj = parts[1];
          const bytes = parseInt(parts[parts.length - 1], 10);
          // Вычитываем тело сообщения нужной байтовой длины
          const enc = new TextEncoder();
          let body = "", taken = 0;
          for (let i = 0; i < buf.length && taken < bytes; i++) {
            taken += enc.encode(buf[i]).length;
            body += buf[i];
          }
          if (taken < bytes) { buf = line + "\r\n" + buf; break; }
          buf = buf.slice(body.length + 2);
          try { onMsg(subj, JSON.parse(body)); } catch (e) {}
        }
      }
    };
    wsList.push(ws);
  }

  function pubNats(subj, obj) {
    const json = JSON.stringify(obj);
    const byteLen = new TextEncoder().encode(json).length;
    const pkt = `PUB ${subj} ${byteLen}\r\n${json}\r\n`;
    wsList.forEach(w => { if (w && w.readyState === 1) w.send(pkt); });
  }

  function startOnlineMatchmaking() {
    const btn = document.getElementById("mp-online-btn");
    const cBtn = document.getElementById("mp-cancel-btn");
    if (btn) btn.disabled = true;
    if (cBtn) cBtn.style.display = "inline-block";
    netMode = "online"; started = false; remotePlayers = {};
    roomSubj = "misha_quad3d.lobby_v6";
    setStatus("⏳ Подключение к игровому серверу...");

    const peers = new Map();
    peers.set(MY_ID, Date.now());
    let countdown = null, connected = false;

    const onReady = (ws, tag) => {
      if (!connected) {
        connected = true;
        setStatus(`🟢 В очереди [${tag}] (1/4). Ждём соперников...`);
      }
      pubNats("misha_quad3d.lobby_v6", { type: "hello", id: MY_ID });
    };

    const onMsg = (subj, msg) => {
      if (!msg || msg.id === MY_ID) return;

      if (subj === "misha_quad3d.lobby_v6" && !started) {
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
                  const rId = "misha_quad3d.race_" + sorted.join("_");
                  pubNats("misha_quad3d.lobby_v6", { type: "go", id: MY_ID, room: rId, players: sorted });
                  enterRaceRoom(rId, sorted);
                }
              } else {
                setStatus(`🟢 Найдено игроков: ${peers.size}/4! Старт через ${countdown}с...`);
              }
            }, 1000);
          }
          if (peers.size >= 4 && isHost) {
            clearInterval(lobbyTimer);
            const rId = "misha_quad3d.race_" + sorted.join("_");
            pubNats("misha_quad3d.lobby_v6", { type: "go", id: MY_ID, room: rId, players: sorted });
            enterRaceRoom(rId, sorted);
          } else if (countdown !== null) {
            setStatus(`🟢 Найдено игроков: ${peers.size}/4! Старт через ${countdown}с...`);
          }
        } else if (msg.type === "go" && Array.isArray(msg.players) && msg.players.includes(MY_ID)) {
          enterRaceRoom(msg.room, msg.players);
        }
      } else if (subj === roomSubj && msg.type === "pos") {
        msg.lastSeen = Date.now();
        remotePlayers[msg.id] = msg;
      }
    };

    connectNats("wss://demo." + "nats.io" + ":8443", "NATS", onReady, onMsg);

    setTimeout(() => {
      if (!connected && netMode === "online") {
        setStatus("⚠️ Сервер NATS недоступен у вашего провайдера.");
      }
    }, 5000);

    helloIv = setInterval(() => {
      if (!started) pubNats("misha_quad3d.lobby_v6", { type: "hello", id: MY_ID });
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
  }

  function enterRaceRoom(rId, playersList) {
    if (started) return;
    started = true;
    if (lobbyTimer) clearInterval(lobbyTimer);
    if (helloIv) clearInterval(helloIv);
    roomSubj = rId;
    const cBtn = document.getElementById("mp-cancel-btn");
    if (cBtn) cBtn.style.display = "none";
    setStatus(`🏁 Гонка на ${playersList.length} игроков! Поехали!`);
    if (typeof startQuadGame === "function") startQuadGame();
  }

  setInterval(() => {
    if (netMode === "online" && started && typeof quadGroup !== "undefined" && typeof gameState !== "undefined" && gameState === "play") {
      pubNats(roomSubj, {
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