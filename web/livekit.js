/* Sidedesk v2 — LiveKit Voice Call Handler
   Manages WebRTC voice calls via LiveKit JS SDK (loaded from CDN). */

(function () {
  'use strict';

  let room = null;
  let localAudioTrack = null;
  let muted = false;

  // ---------------------------------------------------------------------------
  // API Helper
  // ---------------------------------------------------------------------------

  async function api(method, path, body) {
    const opts = { method, headers: {} };
    if (body) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(path, opts);
    if (!res.ok) {
      const text = await res.text();
      throw new Error(text || res.statusText);
    }
    return res.json();
  }

  // ---------------------------------------------------------------------------
  // Active recognition/synthesis cleanup — prevents stale state between calls
  // ---------------------------------------------------------------------------

  var _activeRecognition = null;
  var _activeVAD = null; // { stream, ctx, timer }

  function killActiveAudio() {
    window.speechSynthesis.cancel();
    if (_activeRecognition) {
      try { _activeRecognition.stop(); } catch (e) {}
      _activeRecognition = null;
    }
    if (_activeVAD) {
      if (_activeVAD.timer) clearInterval(_activeVAD.timer);
      if (_activeVAD.ctx) try { _activeVAD.ctx.close(); } catch (e) {}
      if (_activeVAD.stream) _activeVAD.stream.getTracks().forEach(function (t) { t.stop(); });
      _activeVAD = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Web Speech API — TTS (with Chrome cancel-bug workaround)
  // ---------------------------------------------------------------------------

  function speak(text) {
    return new Promise(function (resolve) {
      if (!window.speechSynthesis) {
        console.warn('[Sidedesk] SpeechSynthesis not available');
        resolve();
        return;
      }
      // Chrome bug: cancel() then immediate speak() kills the new utterance.
      // Fix: cancel, wait a tick, then speak.
      window.speechSynthesis.cancel();
      setTimeout(function () {
        var utterance = new SpeechSynthesisUtterance(text);
        utterance.lang = 'en-US';
        utterance.rate = 1.0;
        // Chrome pauses long utterances (~15s). Keep-alive timer resumes them.
        var keepAlive = setInterval(function () {
          if (!window.speechSynthesis.speaking) { clearInterval(keepAlive); return; }
          if (window.speechSynthesis.paused) window.speechSynthesis.resume();
        }, 5000);
        utterance.onend = function () { clearInterval(keepAlive); resolve(); };
        utterance.onerror = function () { clearInterval(keepAlive); resolve(); };
        window.speechSynthesis.speak(utterance);
      }, 80);
    });
  }

  // ---------------------------------------------------------------------------
  // Web Speech API — STT
  // ---------------------------------------------------------------------------

  function listenSpeech(timeoutMs) {
    timeoutMs = timeoutMs || 30000;
    return new Promise(function (resolve) {
      killActiveAudio(); // clean slate
      var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SR) {
        console.warn('[Sidedesk] SpeechRecognition not available');
        resolve('[speech recognition not available]');
        return;
      }
      var recognition = new SR();
      _activeRecognition = recognition;
      recognition.continuous = true;
      recognition.interimResults = false;
      recognition.lang = 'en-US';
      recognition.maxAlternatives = 1;

      var resolved = false;
      var transcript = '';
      var silenceTimer = null;

      function done(result) {
        if (resolved) return;
        resolved = true;
        clearTimeout(timer);
        if (silenceTimer) clearTimeout(silenceTimer);
        try { recognition.stop(); } catch (e) {}
        _activeRecognition = null;
        resolve(result);
      }

      var timer = setTimeout(function () { done(transcript || '[no response]'); }, timeoutMs);

      recognition.onresult = function (event) {
        for (var i = event.resultIndex; i < event.results.length; i++) {
          if (event.results[i].isFinal) {
            transcript += event.results[i][0].transcript + ' ';
          }
        }
        if (silenceTimer) clearTimeout(silenceTimer);
        silenceTimer = setTimeout(function () { done(transcript.trim()); }, 2000);
      };

      recognition.onerror = function (event) {
        if (event.error === 'no-speech') return;
        done(transcript || '[no response]');
      };

      recognition.onend = function () {
        if (!resolved) {
          try { recognition.start(); } catch (e) { done(transcript || '[no response]'); }
        }
      };

      recognition.start();
    });
  }

  // ---------------------------------------------------------------------------
  // Voice Activity Detection (AudioContext) — for barge-in during TTS
  // Uses a SEPARATE mic stream with echoCancellation so it hears the user
  // but not the TTS playing through the speakers.
  // ---------------------------------------------------------------------------

  function startVAD(onVoiceDetected) {
    return navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    }).then(function (stream) {
      var ctx = new AudioContext();
      var source = ctx.createMediaStreamSource(stream);
      var analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.3;
      source.connect(analyser);
      var dataArray = new Uint8Array(analyser.frequencyBinCount);
      var voiceFrames = 0;

      var timer = setInterval(function () {
        analyser.getByteFrequencyData(dataArray);
        var sum = 0;
        for (var i = 0; i < dataArray.length; i++) sum += dataArray[i];
        var avg = sum / dataArray.length;
        if (avg > 15) {
          voiceFrames++;
          // Require ~240ms of sustained voice (3 frames) to avoid false positives
          if (voiceFrames >= 3) onVoiceDetected();
        } else {
          voiceFrames = 0;
        }
      }, 80);

      _activeVAD = { stream: stream, ctx: ctx, timer: timer };
      return _activeVAD;
    }).catch(function (e) {
      console.warn('[Sidedesk] VAD mic access failed:', e.message);
      return null;
    });
  }

  function stopVAD() {
    if (_activeVAD) {
      if (_activeVAD.timer) clearInterval(_activeVAD.timer);
      if (_activeVAD.ctx) try { _activeVAD.ctx.close(); } catch (e) {}
      if (_activeVAD.stream) _activeVAD.stream.getTracks().forEach(function (t) { t.stop(); });
      _activeVAD = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Speak + Listen with Barge-In
  //
  // Two parallel barge-in detectors:
  //   1. AudioContext VAD — detects voice energy from a separate echo-cancelled
  //      mic stream. Fast, works even when Web Speech API is blocked by TTS.
  //   2. Web Speech API interimResults — if STT picks up any word during TTS,
  //      that also triggers barge-in.
  //
  // Chrome cancel-bug fix: 80ms pause between cancel() and speak().
  // Chrome pause-bug fix: keep-alive timer resumes paused synthesis.
  // ---------------------------------------------------------------------------

  function speakAndListen(text, timeoutMs) {
    timeoutMs = timeoutMs || 30000;

    // Clean up any leftover state from previous calls
    killActiveAudio();

    return new Promise(function (resolve) {
      var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SR) {
        speak(text).then(function () { resolve('[speech recognition not available]'); });
        return;
      }

      var resolved = false;
      var transcript = '';
      var silenceTimer = null;
      var speaking = true;
      var bargedIn = false;
      var keepAlive = null;

      function cleanup() {
        if (resolved) return;
        resolved = true;
        clearTimeout(timer);
        if (silenceTimer) clearTimeout(silenceTimer);
        if (keepAlive) clearInterval(keepAlive);
        window.speechSynthesis.cancel();
        try { recognition.stop(); } catch (e) {}
        _activeRecognition = null;
        stopVAD();
        if (localAudioTrack && !muted) localAudioTrack.unmute();
      }

      function bargeIn() {
        if (!speaking || bargedIn) return;
        bargedIn = true;
        speaking = false;
        console.log('[Sidedesk] Barge-in detected — cancelling TTS');
        window.speechSynthesis.cancel();
        if (keepAlive) { clearInterval(keepAlive); keepAlive = null; }
        stopVAD();
        if (localAudioTrack && !muted) localAudioTrack.unmute();
      }

      // Overall timeout
      var timer = setTimeout(function () {
        cleanup();
        resolve(transcript || '[no response]');
      }, timeoutMs);

      // --- STT setup ---
      var recognition = new SR();
      _activeRecognition = recognition;
      recognition.continuous = true;
      recognition.interimResults = true; // Interim results enable faster barge-in
      recognition.lang = 'en-US';
      recognition.maxAlternatives = 1;

      recognition.onresult = function (event) {
        for (var i = event.resultIndex; i < event.results.length; i++) {
          if (event.results[i].isFinal) {
            transcript += event.results[i][0].transcript + ' ';
          } else if (speaking) {
            // Interim result while TTS playing = barge-in via STT
            bargeIn();
          }
        }
        // Only start silence countdown if TTS is done or user barged in
        // (don't timeout while agent is still speaking)
        if (!speaking) {
          if (silenceTimer) clearTimeout(silenceTimer);
          silenceTimer = setTimeout(function () {
            cleanup();
            resolve(transcript.trim() || '[no response]');
          }, 2500);
        }
      };

      recognition.onerror = function (event) {
        if (event.error === 'no-speech') return;
        // Don't bail during TTS — Chrome fires no-speech errors while TTS plays
        if (speaking) return;
        cleanup();
        resolve(transcript || '[no response]');
      };

      recognition.onend = function () {
        if (!resolved) {
          // Small delay before restart to avoid rapid cycling
          setTimeout(function () {
            if (resolved) return;
            try { recognition.start(); } catch (e) {
              cleanup();
              resolve(transcript || '[no response]');
            }
          }, 100);
        }
      };

      // --- Mute LiveKit mic during TTS (prevents echo to server) ---
      if (localAudioTrack && !muted) localAudioTrack.mute();

      // --- Start VAD for barge-in (separate echo-cancelled mic) ---
      startVAD(bargeIn);

      // --- Start TTS (with Chrome cancel-bug workaround: 80ms delay) ---
      window.speechSynthesis.cancel();
      setTimeout(function () {
        if (resolved) return;
        var utterance = new SpeechSynthesisUtterance(text);
        utterance.lang = 'en-US';
        utterance.rate = 1.0;
        // Chrome pause-bug keep-alive
        keepAlive = setInterval(function () {
          if (!window.speechSynthesis.speaking) { clearInterval(keepAlive); keepAlive = null; return; }
          if (window.speechSynthesis.paused) window.speechSynthesis.resume();
        }, 5000);
        utterance.onend = function () {
          speaking = false;
          if (keepAlive) { clearInterval(keepAlive); keepAlive = null; }
          stopVAD();
          if (localAudioTrack && !muted) localAudioTrack.unmute();
          // TTS finished naturally — if no transcript yet, start a generous
          // silence countdown so user has time to respond
          if (!resolved && !transcript) {
            if (silenceTimer) clearTimeout(silenceTimer);
            silenceTimer = setTimeout(function () {
              cleanup();
              resolve(transcript.trim() || '[no response]');
            }, 8000); // 8s to respond after TTS finishes
          }
        };
        utterance.onerror = function () {
          speaking = false;
          if (keepAlive) { clearInterval(keepAlive); keepAlive = null; }
          stopVAD();
          if (localAudioTrack && !muted) localAudioTrack.unmute();
        };
        window.speechSynthesis.speak(utterance);

        // Start STT immediately (no delay)
        try { recognition.start(); } catch (e) {}
      }, 80);
    });
  }

  // ---------------------------------------------------------------------------
  // RPC Handlers (agent -> browser)
  // ---------------------------------------------------------------------------

  function registerRpcHandlers() {
    if (!room || !room.localParticipant || !room.localParticipant.registerRpcMethod) {
      console.warn('[Sidedesk] RPC registration not available — SDK may be too old');
      return;
    }

    // say_and_listen: speak with barge-in — user can interrupt TTS by talking
    room.localParticipant.registerRpcMethod('sidedesk.say_and_listen', async function (data) {
      var payload = JSON.parse(data.payload);
      var response = await speakAndListen(payload.message || '', 40000);
      return JSON.stringify({ response: response });
    });

    // say: speak without waiting for user response
    room.localParticipant.registerRpcMethod('sidedesk.say', async function (data) {
      killActiveAudio(); // clean slate
      var payload = JSON.parse(data.payload);
      if (localAudioTrack && !muted) localAudioTrack.mute();
      await speak(payload.message || '');
      if (localAudioTrack && !muted) localAudioTrack.unmute();
      return JSON.stringify({ ok: true });
    });

    // listen: wait for user speech only
    room.localParticipant.registerRpcMethod('sidedesk.listen', async function (data) {
      var payload = JSON.parse(data.payload);
      var timeout = (payload.timeout || 30) * 1000;
      var response = await listenSpeech(timeout);
      return JSON.stringify({ response: response });
    });

    // text_and_ask: question pushed to inbox — speak it aloud if on call
    room.localParticipant.registerRpcMethod('sidedesk.text_and_ask', async function (data) {
      var payload = JSON.parse(data.payload);
      if (payload.message) speak(payload.message);
      return JSON.stringify({ ok: true });
    });

    console.log('[Sidedesk] RPC handlers registered');
  }

  // ---------------------------------------------------------------------------
  // Start Call
  // ---------------------------------------------------------------------------

  async function startCall() {
    const app = window.sidedeskApp;
    if (!app) return;

    if (app.state.callActive) {
      console.warn('Call already active');
      return;
    }

    try {
      // Try to join an existing session first, otherwise start a new one
      let result;
      try {
        result = await api('POST', '/session/join');
      } catch (joinErr) {
        // No existing session — start a new one
        result = await api('POST', '/session/start', { skip_push: true });
      }

      if (!result.success && !result.user_token) {
        throw new Error(result.error || 'Failed to start session');
      }

      const livekitUrl = result.livekit_url;
      const token = result.user_token;

      if (!livekitUrl || !token) {
        throw new Error('Missing LiveKit URL or token from session start');
      }

      // Connect to LiveKit room
      if (typeof LivekitClient === 'undefined') {
        console.error('LiveKit client SDK not loaded');
        throw new Error('LiveKit SDK not loaded. Check CDN link.');
      }

      room = new LivekitClient.Room({
        adaptiveStream: true,
        dynacast: true,
      });

      // Handle room events
      room.on(LivekitClient.RoomEvent.TrackSubscribed, handleTrackSubscribed);
      room.on(LivekitClient.RoomEvent.TrackUnsubscribed, handleTrackUnsubscribed);
      room.on(LivekitClient.RoomEvent.Disconnected, handleDisconnected);

      await room.connect(livekitUrl, token);

      // Register RPC handlers for agent communication (say, listen, text_and_ask)
      registerRpcHandlers();

      // Publish local microphone
      try {
        localAudioTrack = await LivekitClient.createLocalAudioTrack();
        await room.localParticipant.publishTrack(localAudioTrack);
      } catch (micErr) {
        console.warn('Microphone access denied or unavailable:', micErr.message);
        // Continue without mic — user can still hear agent
      }

      // Update UI
      app.state.callActive = true;
      app.state.agentStatus = 'oncall';
      app.showCallBar();
      app.updateAgentUI();
      muted = false;
      updateMuteButton();

    } catch (e) {
      console.error('Failed to start call:', e);
      alert('Could not start voice call: ' + e.message);
    }
  }

  // ---------------------------------------------------------------------------
  // End Call
  // ---------------------------------------------------------------------------

  async function endCall() {
    const app = window.sidedeskApp;

    try {
      // Notify backend
      await api('POST', '/session/end');
    } catch (e) {
      console.warn('Error ending session on server:', e.message);
    }

    // Disconnect LiveKit
    if (room) {
      try {
        room.disconnect();
      } catch (e) {
        // ignore
      }
      room = null;
    }

    if (localAudioTrack) {
      try {
        localAudioTrack.stop();
      } catch (e) {
        // ignore
      }
      localAudioTrack = null;
    }

    // Update UI
    if (app) {
      app.state.callActive = false;
      app.state.agentStatus = 'online';
      app.hideCallBar();
      app.updateAgentUI();
    }

    muted = false;
  }

  // ---------------------------------------------------------------------------
  // Mute Toggle
  // ---------------------------------------------------------------------------

  function toggleMute() {
    if (!localAudioTrack) return;

    muted = !muted;
    if (muted) {
      localAudioTrack.mute();
    } else {
      localAudioTrack.unmute();
    }
    updateMuteButton();
  }

  function updateMuteButton() {
    const app = window.sidedeskApp;
    if (!app || !app.el.btnMute) return;

    if (muted) {
      app.el.btnMute.textContent = 'Unmute';
      app.el.btnMute.classList.add('muted');
    } else {
      app.el.btnMute.textContent = 'Mute';
      app.el.btnMute.classList.remove('muted');
    }
  }

  // ---------------------------------------------------------------------------
  // LiveKit Event Handlers
  // ---------------------------------------------------------------------------

  function handleTrackSubscribed(track, publication, participant) {
    if (track.kind === 'audio') {
      // Attach remote audio to a hidden <audio> element
      const audioEl = track.attach();
      audioEl.id = 'lk-audio-' + participant.identity;
      audioEl.style.display = 'none';
      document.body.appendChild(audioEl);
    }
  }

  function handleTrackUnsubscribed(track, publication, participant) {
    // Remove any attached audio elements
    const elements = track.detach();
    elements.forEach((el) => el.remove());
  }

  function handleDisconnected() {
    const app = window.sidedeskApp;
    if (app && app.state.callActive) {
      app.state.callActive = false;
      app.state.agentStatus = 'online';
      app.hideCallBar();
      app.updateAgentUI();
    }
    room = null;
    localAudioTrack = null;
    muted = false;
  }

  // ---------------------------------------------------------------------------
  // Expose API
  // ---------------------------------------------------------------------------

  window.sidedeskCall = {
    startCall,
    endCall,
    toggleMute,
  };
})();
