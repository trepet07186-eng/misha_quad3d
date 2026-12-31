(function() {
  const MY_ID = "p_" + Math.random().toString(36).slice(2, 7);
  const IS_LAN = (location.port === "8096");
  let netMode = IS_LAN ? "lan" : "solo";
  let remotePlayers = {};
  let wsList = [], roomSubj = "misha_quad3d.lobby_v7", isHost = false, lobbyTimer = null, helloIv = null, started = false;
  let finishOrder = [], myFinished = false;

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

    // Защита от «залипания» руля влево на телефоне (обнуляем гироскоп, если активен режим «Кнопки»)
    window.addEventListener("touchend", () => {
      if (typeof ctrl !== "undefined") { ctrl.left = false; ctrl.right = false; }
    }, { passive: true });
    window.addEventListener("touchcancel", () => {
      if (typeof ctrl !== "undefined") { ctrl.left = false; ctrl.right = false; }
    }, { passive: true });
    setInterval(() => {
      if (typeof gyroActive !== "undefined" && !gyroActive && typeof tiltSteer !== "undefined") {
        tiltSteer = 0;
      }
    }, 30);
  }

  function setStatus(txt) {
    const el = document.getElementById("mp-status");
    if (el) el.textContent = txt;
  }

  function cancelMatchmaking() {
    if (lobbyTimer) clearInterval(lobbyTimer);
    if (helloIv) clearInterval(helloIv);
    wsList.forEach(w => { try { w.close(); } catch (e) {} });
    wsList = []; netMode = "solo"; started = false; remotePlayers = {}; finishOrder = []; myFinished = false;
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
    netMode = "online"; started = false; remotePlayers = {}; finishOrder = []; myFinished = false;
    roomSubj = "misha_quad3d.lobby_v7";
    setStatus("⏳ Подключение к игровому серверу...");

    const peers = new Map();
    peers.set(MY_ID, Date.now());
    let countdown = null, connected = false;

    const onReady = (ws, tag) => {
      if (!connected) {
        connected = true;
        setStatus(`🟢 В очереди [${tag}] (1/4). Ждём соперников...`);
      }
      pubNats("misha_quad3d.lobby_v7", { type: "hello", id: MY_ID });
    };

    const onMsg = (subj, msg) => {
      if (!msg || msg.id === MY_ID) return;

      if (subj === "misha_quad3d.lobby_v7" && !started) {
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
                  pubNats("misha_quad3d.lobby_v7", { type: "go", id: MY_ID, room: rId, players: sorted });
                  setTimeout(() => enterRaceRoom(rId, sorted), 450); // компенсация пинга для одновременного старта
                }
              } else {
                setStatus(`🟢 Найдено игроков: ${peers.size}/4! Старт через ${countdown}с...`);
              }
            }, 1000);
          }
          if (peers.size >= 4 && isHost) {
            clearInterval(lobbyTimer);
            const rId = "misha_quad3d.race_" + sorted.join("_");
            pubNats("misha_quad3d.lobby_v7", { type: "go", id: MY_ID, room: rId, players: sorted });
            setTimeout(() => enterRaceRoom(rId, sorted), 450);
          } else if (countdown !== null) {
            setStatus(`🟢 Найдено игроков: ${peers.size}/4! Старт через ${countdown}с...`);
          }
        } else if (msg.type === "go" && Array.isArray(msg.players) && msg.players.includes(MY_ID)) {
          enterRaceRoom(msg.room, msg.players);
        }
      } else if (subj === roomSubj) {
        if (msg.type === "pos") {
          msg.lastSeen = Date.now();
          remotePlayers[msg.id] = msg;
        } else if (msg.type === "fin" && !finishOrder.includes(msg.id)) {
          finishOrder.push(msg.id);
        }
      }
    };

    connectNats("wss://demo." + "nats.io" + ":8443", "NATS", onReady, onMsg);

    helloIv = setInterval(() => {
      if (!started) pubNats("misha_quad3d.lobby_v7", { type: "hello", id: MY_ID });
    }, 1000);
  }

  function enterRaceRoom(rId, playersList) {
    if (started) return;
    started = true; finishOrder = []; myFinished = false;
    if (lobbyTimer) clearInterval(lobbyTimer);
    if (helloIv) clearInterval(helloIv);
    roomSubj = rId;
    const cBtn = document.getElementById("mp-cancel-btn");
    if (cBtn) cBtn.style.display = "none";
    setStatus(`🏁 Гонка на ${playersList.length} игроков! Поехали!`);

    if (typeof startQuadGame === "function") {
      startQuadGame();
      // Удаляем лишних ботов со сцены и из массива bots, чтобы счётчик места показывал 1 / N
      setTimeout(() => {
        if (typeof bots !== "undefined" && typeof scene !== "undefined") {
          const needRivals = Math.max(1, playersList.length - 1);
          while (bots.length > needRivals) {
            const removed = bots.pop();
            if (removed && removed.mesh) scene.remove(removed.mesh);
          }
          if (typeof updateQuadHUD === "function") updateQuadHUD();
        }
      }, 60);
    }
  }

  setInterval(() => {
    if (netMode === "online" && started && typeof quadGroup !== "undefined" && typeof gameState !== "undefined") {
      if (gameState === "play") {
        pubNats(roomSubj, {
          type: "pos",
          id: MY_ID,
          x: +quadGroup.position.x.toFixed(2),
          y: +quadGroup.position.y.toFixed(2),
          z: +quadGroup.position.z.toFixed(2),
          ry: +quadGroup.rotation.y.toFixed(3)
        });
      } else if (gameState === "finish" && !myFinished) {
        myFinished = true;
        if (!finishOrder.includes(MY_ID)) finishOrder.push(MY_ID);
        pubNats(roomSubj, { type: "fin", id: MY_ID });
        const place = finishOrder.indexOf(MY_ID) + 1;
        const mTitle = document.getElementById("m-title");
        if (mTitle) {
          const labels = ["🥇 1-е место! Чемпион!", "🥈 2-е место! Отличная гонка!", "🥉 3-е место! Подиум!", "🏁 4-е место! Финиш!"];
          mTitle.textContent = labels[place - 1] || `🏁 ${place}-е место!`;
        }
      }
    }
  }, 50);

  function syncRemoteRivals() {
    requestAnimationFrame(syncRemoteRivals);
    if (typeof bots === "undefined" || !bots.length || typeof gameState === "undefined") return;
    if (gameState !== "play" && gameState !== "finish") return;
    const now = Date.now();
    const ids = Object.keys(remotePlayers).filter(id => !remotePlayers[id].lastSeen || (now - remotePlayers[id].lastSeen < 5000));

    for (let i = 0; i < bots.length; i++) {
      const bm = bots[i].mesh;
      if (!bm) continue;
      if (i < ids.length) {
        const rp = remotePlayers[ids[i]];
        bm.visible = true;
        bm.position.x += (rp.x - bm.position.x) * 0.4;
        bm.position.y += (rp.y - bm.position.y) * 0.4;
        bm.position.z += (rp.z - bm.position.z) * 0.4;
        bm.rotation.y = rp.ry;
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