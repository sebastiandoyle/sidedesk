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
      // Request session from backend (skip_push=true for web — no iOS push needed)
      const result = await api('POST', '/session/start', { skip_push: true });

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
