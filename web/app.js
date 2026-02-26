/* Sidedesk v2 — Outlook 2003 Web Client
   Plain JS, no frameworks. Connects to FastAPI backend via REST + WebSocket. */

(function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------

  const state = {
    messages: [],
    selectedMessageId: null,
    currentFolder: 'inbox',
    callActive: false,
    callTimer: 0,
    agentStatus: 'offline', // online, busy, idle, offline, oncall
    wsConnected: false,
    searchQuery: '',
    contactPopupVisible: false,
    replyAttachments: [], // [{id, filename, size, mime_type}]
  };

  let ws = null;
  let wsReconnectDelay = 1000;
  let wsReconnectTimer = null;
  let callTimerInterval = null;

  // ---------------------------------------------------------------------------
  // DOM References
  // ---------------------------------------------------------------------------

  const $ = (id) => document.getElementById(id);
  const el = {
    titlebarText: $('titlebarText'),
    msgItems: $('msgItems'),
    readingHeader: $('readingHeader'),
    readingSubject: $('readingSubject'),
    readingMeta: $('readingMeta'),
    readingBody: $('readingBody'),
    inlineReply: $('inlineReply'),
    replyLabel: $('replyLabel'),
    replyTextarea: $('replyTextarea'),
    btnSend: $('btnSend'),
    inboxBadge: $('inboxBadge'),
    agentDot: $('agentDot'),
    agentStatusLabel: $('agentStatusLabel'),
    callBar: $('callBar'),
    callTimer: $('callTimer'),
    btnMute: $('btnMute'),
    btnEndCall: $('btnEndCall'),
    contactPopup: $('contactPopup'),
    cpDot: $('cpDot'),
    cpStatusText: $('cpStatusText'),
    cpCallBtn: $('cpCallBtn'),
    cpMsgBtn: $('cpMsgBtn'),
    searchBar: $('searchBar'),
    searchInput: $('searchInput'),
    statusConnection: $('statusConnection'),
    statusUnread: $('statusUnread'),
    statusSelected: $('statusSelected'),
    navAgent: $('navAgent'),
    navFolders: $('navFolders'),
    msgListHeader: $('msgListHeader'),
    readingPane: $('readingPane'),
    btnAttach: $('btnAttach'),
    replyFileInput: $('replyFileInput'),
    replyAttachChips: $('replyAttachChips'),
  };

  // ---------------------------------------------------------------------------
  // Time Formatting
  // ---------------------------------------------------------------------------

  function formatTime(ts) {
    if (!ts) return '';
    const d = new Date(ts * 1000);
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const yesterday = new Date(today.getTime() - 86400000);
    const msgDay = new Date(d.getFullYear(), d.getMonth(), d.getDate());

    if (msgDay.getTime() === today.getTime()) {
      return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
    }
    if (msgDay.getTime() === yesterday.getTime()) {
      return 'Yesterday';
    }
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return days[d.getDay()] + ' ' + d.getDate() + ' ' + months[d.getMonth()];
  }

  function formatCallTimer(seconds) {
    const m = Math.floor(seconds / 60).toString().padStart(2, '0');
    const s = (seconds % 60).toString().padStart(2, '0');
    return m + ':' + s;
  }

  function formatFileSize(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }

  // ---------------------------------------------------------------------------
  // Escape HTML
  // ---------------------------------------------------------------------------

  function esc(str) {
    if (!str) return '';
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }

  // ---------------------------------------------------------------------------
  // API Helpers
  // ---------------------------------------------------------------------------

  async function api(method, path, body) {
    const opts = { method, headers: {} };
    if (body) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(path, opts);
    if (!res.ok) throw new Error(res.statusText);
    return res.json();
  }

  // ---------------------------------------------------------------------------
  // WebSocket
  // ---------------------------------------------------------------------------

  function connectWS() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(proto + '//' + location.host + '/ws');

    ws.onopen = () => {
      state.wsConnected = true;
      wsReconnectDelay = 1000;
      updateStatusBar();
    };

    ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(evt.data);
        handleWSEvent(msg.event, msg.data);
      } catch (e) {
        console.error('WS parse error', e);
      }
    };

    ws.onclose = () => {
      state.wsConnected = false;
      updateStatusBar();
      scheduleReconnect();
    };

    ws.onerror = () => {
      state.wsConnected = false;
      updateStatusBar();
    };
  }

  function scheduleReconnect() {
    if (wsReconnectTimer) return;
    wsReconnectTimer = setTimeout(() => {
      wsReconnectTimer = null;
      wsReconnectDelay = Math.min(wsReconnectDelay * 2, 30000);
      connectWS();
    }, wsReconnectDelay);
  }

  function sendWSPing() {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'ping' }));
    }
  }

  function handleWSEvent(event, data) {
    switch (event) {
      case 'connected':
        state.agentStatus = 'online';
        if (data.unread !== undefined) updateUnreadBadge(data.unread);
        updateAgentUI();
        updateStatusBar();
        break;

      case 'message.new':
        handleNewMessage(data);
        break;

      case 'message.updated':
        handleMessageUpdate(data);
        break;

      case 'message.deleted':
        handleMessageDelete(data);
        break;

      case 'call.started':
        state.callActive = true;
        state.agentStatus = 'oncall';
        showCallBar();
        updateAgentUI();
        break;

      case 'call.ended':
        state.callActive = false;
        state.agentStatus = 'online';
        hideCallBar();
        updateAgentUI();
        break;

      case 'pong':
        break;
    }
  }

  // ---------------------------------------------------------------------------
  // Message Handling
  // ---------------------------------------------------------------------------

  function handleNewMessage(msg) {
    // Check if already exists
    const idx = state.messages.findIndex((m) => m.id === msg.id);
    if (idx >= 0) {
      state.messages[idx] = msg;
    } else {
      state.messages.unshift(msg);
    }
    renderMessageList();
    updateUnreadCount();

    // Flash the new row
    setTimeout(() => {
      const row = document.querySelector('[data-msg-id="' + msg.id + '"]');
      if (row && !row.classList.contains('selected')) {
        row.classList.add('flash');
        setTimeout(() => row.classList.remove('flash'), 1300);
      }
    }, 50);
  }

  function handleMessageUpdate(msg) {
    const idx = state.messages.findIndex((m) => m.id === msg.id);
    if (idx >= 0) {
      state.messages[idx] = msg;
      renderMessageList();
      if (state.selectedMessageId === msg.id) {
        renderReadingPane(msg);
      }
    }
    updateUnreadCount();
  }

  function handleMessageDelete(data) {
    if (data.all) {
      state.messages = [];
    } else if (data.id) {
      state.messages = state.messages.filter((m) => m.id !== data.id);
      if (state.selectedMessageId === data.id) {
        state.selectedMessageId = null;
        clearReadingPane();
      }
    }
    renderMessageList();
    updateUnreadCount();
  }

  // ---------------------------------------------------------------------------
  // Fetch Messages
  // ---------------------------------------------------------------------------

  async function fetchMessages() {
    try {
      const data = await api('GET', '/messages?status=' + state.currentFolder + '&limit=100');
      state.messages = data.messages || [];
      renderMessageList();
      updateUnreadCount();
    } catch (e) {
      console.error('Failed to fetch messages', e);
    }
  }

  async function refreshInbox() {
    await fetchMessages();
  }

  // ---------------------------------------------------------------------------
  // Select Message
  // ---------------------------------------------------------------------------

  async function selectMessage(msgId) {
    state.selectedMessageId = msgId;
    const msg = state.messages.find((m) => m.id === msgId);
    if (!msg) return;

    // Mark as read
    if (!msg.read) {
      try {
        await api('PATCH', '/messages/' + msgId, { read: true });
        msg.read = true;
        renderMessageList();
        updateUnreadCount();
      } catch (e) {
        console.error('Failed to mark as read', e);
      }
    }

    renderReadingPane(msg);
    renderMessageList();
    updateStatusBar();
  }

  // ---------------------------------------------------------------------------
  // Delete Message
  // ---------------------------------------------------------------------------

  async function deleteSelected() {
    if (!state.selectedMessageId) return;
    try {
      await api('PATCH', '/messages/' + state.selectedMessageId, { status: 'deleted' });
      state.messages = state.messages.filter((m) => m.id !== state.selectedMessageId);
      state.selectedMessageId = null;
      clearReadingPane();
      renderMessageList();
      updateUnreadCount();
    } catch (e) {
      console.error('Failed to delete', e);
    }
  }

  // ---------------------------------------------------------------------------
  // Send Reply
  // ---------------------------------------------------------------------------

  async function sendReply() {
    const text = el.replyTextarea.value.trim();
    if (!text) {
      showReplyError('Please type a message before sending.');
      return;
    }
    if (!state.selectedMessageId) return;

    var payload = { text: text, reply_to: state.selectedMessageId };
    if (state.replyAttachments.length > 0) {
      payload.attachment_ids = state.replyAttachments.map(function (a) { return a.id; });
    }

    try {
      await api('POST', '/messages', payload);
      el.replyTextarea.value = '';
      clearReplyAttachments();
      hideReplyError();

      // If replying to a text-and-ask message, resolve the pending future
      var selectedMsg = state.messages.find(function (m) { return m.id === state.selectedMessageId; });
      if (selectedMsg && selectedMsg.data && selectedMsg.data.reply_id) {
        try {
          await api('POST', '/text-reply', { id: selectedMsg.data.reply_id, text: text });
        } catch (e2) {
          console.warn('text-reply routing failed (may have timed out):', e2);
        }
      }
    } catch (e) {
      console.error('Failed to send reply', e);
      showReplyError('Message not sent. Check your connection.');
    }
  }

  function showReplyError(msg) {
    let errEl = document.querySelector('.reply-error');
    if (!errEl) {
      errEl = document.createElement('div');
      errEl.className = 'reply-error';
      el.btnSend.parentElement.appendChild(errEl);
    }
    errEl.textContent = msg;
    errEl.style.display = 'block';
    setTimeout(() => { errEl.style.display = 'none'; }, 5000);
  }

  function hideReplyError() {
    const errEl = document.querySelector('.reply-error');
    if (errEl) errEl.style.display = 'none';
  }

  // ---------------------------------------------------------------------------
  // Reply Attachments
  // ---------------------------------------------------------------------------

  async function uploadReplyFiles(files) {
    if (!files || files.length === 0) return;
    var formData = new FormData();
    for (var i = 0; i < files.length; i++) {
      formData.append('file' + i, files[i]);
    }
    try {
      var res = await fetch('/attachments', { method: 'POST', body: formData });
      if (!res.ok) throw new Error(res.statusText);
      var data = await res.json();
      if (data.files) {
        for (var j = 0; j < data.files.length; j++) {
          state.replyAttachments.push(data.files[j]);
        }
        renderReplyAttachChips();
      }
    } catch (e) {
      console.error('Failed to upload files', e);
      showReplyError('File upload failed. Try again.');
    }
  }

  function renderReplyAttachChips() {
    if (state.replyAttachments.length === 0) {
      el.replyAttachChips.style.display = 'none';
      el.replyAttachChips.innerHTML = '';
      return;
    }
    el.replyAttachChips.style.display = 'flex';
    var html = '';
    for (var i = 0; i < state.replyAttachments.length; i++) {
      var att = state.replyAttachments[i];
      html += '<span class="reply-attach-chip" data-attach-idx="' + i + '">' +
        '<span class="reply-attach-chip-name">' + esc(att.filename) + '</span> ' +
        '<span class="reply-attach-chip-size">(' + formatFileSize(att.size) + ')</span>' +
        '<span class="reply-attach-chip-remove" data-attach-idx="' + i + '">&times;</span>' +
        '</span>';
    }
    el.replyAttachChips.innerHTML = html;
    // Bind remove handlers
    el.replyAttachChips.querySelectorAll('.reply-attach-chip-remove').forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        var idx = parseInt(btn.getAttribute('data-attach-idx'), 10);
        state.replyAttachments.splice(idx, 1);
        renderReplyAttachChips();
      });
    });
  }

  function clearReplyAttachments() {
    state.replyAttachments = [];
    if (el.replyAttachChips) {
      el.replyAttachChips.style.display = 'none';
      el.replyAttachChips.innerHTML = '';
    }
  }

  function showNavDisabledToast(msg) {
    let toast = document.querySelector('.nav-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.className = 'nav-toast';
      document.body.appendChild(toast);
    }
    toast.textContent = msg;
    toast.style.display = 'block';
    toast.style.opacity = '1';
    setTimeout(() => {
      toast.style.opacity = '0';
      setTimeout(() => { toast.style.display = 'none'; }, 300);
    }, 2500);
  }

  // ---------------------------------------------------------------------------
  // Render Message List
  // ---------------------------------------------------------------------------

  function renderMessageList() {
    let msgs = state.messages;

    // Filter by search
    if (state.searchQuery) {
      const q = state.searchQuery.toLowerCase();
      msgs = msgs.filter(
        (m) =>
          (m.title && m.title.toLowerCase().includes(q)) ||
          (m.sender && m.sender.toLowerCase().includes(q))
      );
    }

    let html = '';
    for (const m of msgs) {
      const selectedClass = m.id === state.selectedMessageId ? ' selected' : '';
      const unreadClass = !m.read ? ' unread' : '';
      const time = formatTime(m.created_at);

      var hasAttach = (m.data && m.data.attachments && m.data.attachments.length > 0) || m.type === 'code';
      html +=
        '<div class="msg-row' + unreadClass + selectedClass + '" data-msg-id="' + esc(m.id) + '">' +
        '<div class="msg-col-imp"></div>' +
        '<div class="msg-col-attach">' + (hasAttach ? '<span class="xp-icon-attach"></span>' : '') + '</div>' +
        '<div class="msg-col-from">' + esc(m.sender) + '</div>' +
        '<div class="msg-col-subject" title="' + esc(m.title) + '">' + esc(m.title) + '</div>' +
        '<div class="msg-col-received">' + esc(time) + '</div>' +
        '</div>';
    }

    el.msgItems.innerHTML = html;

    // Attach click handlers
    const rows = el.msgItems.querySelectorAll('.msg-row');
    rows.forEach((row) => {
      row.addEventListener('click', () => {
        const id = row.getAttribute('data-msg-id');
        selectMessage(id);
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Render Reading Pane
  // ---------------------------------------------------------------------------

  function renderReadingPane(msg) {
    // Show header
    el.readingHeader.style.display = 'block';
    el.readingSubject.textContent = msg.title || '(No Subject)';

    const sentTime = formatTime(msg.created_at);
    el.readingMeta.innerHTML =
      '<span class="reading-meta-label">From:</span> <span class="reading-from-link">' + esc(msg.sender) + '</span>' +
      ' &nbsp;&nbsp; <span class="reading-meta-label">Sent:</span> ' + esc(sentTime);

    // Wire From: link to contact popup
    const fromLink = el.readingMeta.querySelector('.reading-from-link');
    if (fromLink) {
      fromLink.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!state.contactPopupVisible) toggleContactPopup();
      });
    }

    // Render attachment bar if attachments exist
    var existingBar = document.querySelector('.attachment-bar');
    if (existingBar) existingBar.remove();
    const data = msg.data || {};
    if (data.attachments && data.attachments.length > 0) {
      var barHtml = '<div class="attachment-bar"><span class="attachment-bar-label">Attachments:</span>';
      for (var ai = 0; ai < data.attachments.length; ai++) {
        var att = data.attachments[ai];
        var attUrl = '/attachments/' + esc(att.id) + '/' + encodeURIComponent(att.filename);
        barHtml += '<a class="attachment-item" href="' + attUrl + '" target="_blank">' +
          '<span class="attachment-item-name">' + esc(att.filename) + '</span> ' +
          '<span class="attachment-item-size">(' + formatFileSize(att.size) + ')</span>' +
          '</a>';
      }
      barHtml += '</div>';
      el.readingHeader.insertAdjacentHTML('afterend', barHtml);
    }

    // Render body based on type
    let bodyHtml = '';

    // Rich email with sections — mixed content in a single email
    if (data.sections && Array.isArray(data.sections)) {
      bodyHtml = renderSections(data.sections);
    } else {
      switch (msg.type) {
        case 'text':
          bodyHtml = renderTextBody(data);
          break;
        case 'code':
          bodyHtml = renderCodeBody(data);
          break;
        case 'table':
          bodyHtml = renderTableBody(data);
          break;
        case 'progress':
          bodyHtml = renderProgressBody(data);
          break;
        default:
          bodyHtml = renderTextBody(data);
      }
    }

    // If this message is a text-and-ask waiting for reply, show indicator
    if (data.reply_id) {
      bodyHtml += '<div class="reply-requested-bar">This message is waiting for your reply</div>';
    }

    el.readingBody.innerHTML = bodyHtml;

    // Show reply area
    el.inlineReply.style.display = 'block';
    el.replyLabel.textContent = 'Reply to ' + (msg.sender || 'Agent') + ':';

    // Auto-focus reply textarea for text-and-ask messages
    if (data.reply_id) {
      setTimeout(function () { el.replyTextarea.focus(); }, 100);
    }

    // Update titlebar
    el.titlebarText.textContent = 'Sidedesk - ' + (msg.title || 'Inbox');
  }

  function clearReadingPane() {
    el.readingHeader.style.display = 'none';
    var existingBar = document.querySelector('.attachment-bar');
    if (existingBar) existingBar.remove();
    el.readingBody.innerHTML = '<p style="color:#666;text-align:center;margin-top:40px">Select a message to read</p>';
    el.inlineReply.style.display = 'none';
    clearReplyAttachments();
    el.titlebarText.textContent = 'Sidedesk - ' + folderLabel(state.currentFolder);
  }

  // --- Type Renderers ---

  function renderTextBody(data) {
    const message = data.body || data.message || '';
    // Convert newlines to paragraphs
    const paragraphs = message.split('\n\n');
    return paragraphs
      .map((p) => {
        const lines = p.split('\n').map((l) => esc(l)).join('<br>');
        return '<p style="margin-bottom:8px">' + lines + '</p>';
      })
      .join('');
  }

  function renderCodeBody(data) {
    const code = data.code || data.message || '';
    const highlightLines = data.highlight || [];
    const filename = data.filename || 'document';
    const rawLang = data.language || '';
    const lang = rawLang.toLowerCase() === 'markdown' ? 'Document' : rawLang;

    const lines = code.split('\n');
    let linesHtml = '';
    for (let i = 0; i < lines.length; i++) {
      const lineNum = i + 1;
      const isHL = highlightLines.includes(lineNum);
      const lineText = applyMarkdownSyntax(esc(lines[i]));
      linesHtml +=
        '<div class="code-line' + (isHL ? ' hl' : '') + '">' +
        '<div class="code-line-num">' + lineNum + '</div>' +
        '<div class="code-line-text">' + lineText + '</div>' +
        '</div>';
    }

    return (
      '<div class="code-card">' +
      '<div class="code-card-header"><span>' + esc(filename) + '</span><span style="font-size:10px;color:#666;font-weight:normal">' + esc(lang.toUpperCase()) + '</span></div>' +
      '<div class="code-block">' + linesHtml + '</div>' +
      '</div>'
    );
  }

  function applyMarkdownSyntax(line) {
    // Apply syntax coloring classes for markdown-like content
    if (line.match(/^# /)) return '<span class="md-h1">' + line + '</span>';
    if (line.match(/^## /)) return '<span class="md-h2">' + line + '</span>';
    if (line.match(/^### /)) return '<span class="md-h3">' + line + '</span>';
    if (line.match(/^- /)) return '<span class="md-bullet">- </span>' + line.substring(2);
    if (line.match(/^\d+\. /)) {
      const numEnd = line.indexOf('. ') + 2;
      return '<span class="md-num">' + line.substring(0, numEnd) + '</span>' + line.substring(numEnd);
    }
    if (line.match(/^\|/)) return '<span class="md-pipe">' + line + '</span>';
    return line;
  }

  function renderTableBody(data) {
    const headers = data.headers || data.columns || [];
    const rows = data.rows || [];

    if (headers.length === 0 && rows.length === 0) {
      return renderTextBody(data);
    }

    let html = '<div class="table-card"><table><thead><tr>';
    for (const h of headers) {
      html += '<th>' + esc(h) + '</th>';
    }
    html += '</tr></thead><tbody>';

    for (const row of rows) {
      html += '<tr>';
      for (const cell of row) {
        const cellStr = String(cell);
        let className = '';
        const lower = cellStr.toLowerCase();
        if (lower === 'in progress') className = 'status-progress';
        else if (lower === 'pending') className = 'status-pending';
        else if (lower === 'done' || lower === 'complete') className = 'status-done';
        else if (lower === 'high') className = 'pri-high';
        else if (lower === 'medium') className = 'pri-medium';
        else if (lower === 'low') className = 'pri-low';

        if (className) {
          html += '<td><span class="' + className + '">' + esc(cellStr) + '</span></td>';
        } else {
          html += '<td>' + esc(cellStr) + '</td>';
        }
      }
      html += '</tr>';
    }
    html += '</tbody></table></div>';
    return html;
  }

  function renderSections(sections) {
    var html = '';
    for (var i = 0; i < sections.length; i++) {
      var s = sections[i];
      var stype = s.type || 'text';
      switch (stype) {
        case 'text':
          html += renderTextBody({ body: s.content || s.body || '' });
          break;
        case 'heading':
          var level = s.level || 2;
          html += '<h' + level + ' style="margin:12px 0 6px;font-family:Tahoma,sans-serif;color:#0A246A">' + esc(s.content || '') + '</h' + level + '>';
          break;
        case 'table':
          html += renderTableBody({ columns: s.columns || s.headers || [], rows: s.rows || [] });
          break;
        case 'code':
          html += renderCodeBody({ code: s.content || s.code || '', language: s.language || '', filename: s.filename || '' });
          break;
        case 'image':
          html += '<div style="margin:8px 0"><img src="' + esc(s.url || s.src || '') + '" alt="' + esc(s.alt || '') + '" style="max-width:100%;border:1px solid #ACA899"></div>';
          break;
        case 'divider':
          html += '<hr style="border:none;border-top:1px solid #ACA899;margin:12px 0">';
          break;
        case 'progress':
          html += renderProgressBody(s);
          break;
        default:
          html += renderTextBody({ body: s.content || '' });
      }
    }
    return html;
  }

  function renderProgressBody(data) {
    const steps = data.steps || [];
    const percent = data.percent || 0;
    const current = data.current != null ? data.current : steps.filter(s => typeof s === 'object' && s.status === 'done').length;
    const total = data.total || steps.length || 1;
    const message = data.message || '';

    let html = '';
    if (message) {
      html += '<p style="margin-bottom:8px">' + esc(message) + '</p>';
    }

    // Step list
    if (steps.length > 0) {
      html += '<ul class="progress-step-list">';
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        const label = typeof step === 'string' ? step : (step.label || step.name || '');
        const status = typeof step === 'string' ? (i < current ? 'done' : i === current ? 'active' : 'pending') : (step.status || 'pending');

        let iconClass = 'step-pending-icon';
        let iconChar = '&#9675;';
        if (status === 'done') {
          iconClass = 'step-done-icon';
          iconChar = '&#10003;';
        } else if (status === 'active') {
          iconClass = 'step-active-icon';
          iconChar = '&#9654;';
        }

        html +=
          '<li class="progress-step">' +
          '<span class="step-icon ' + iconClass + '">' + iconChar + '</span> ' +
          (status === 'active' ? '<strong>' + esc(label) + '</strong>' : esc(label)) +
          '</li>';
      }
      html += '</ul>';
    }

    // XP Progress bar
    const segmentCount = Math.round((percent / 100) * 30);
    html += '<div class="xp-progress-wrap"><div class="xp-progress-trough">';
    for (let i = 0; i < segmentCount; i++) {
      html += '<div class="xp-progress-segment"></div>';
    }
    html += '<div class="xp-progress-empty"></div>';
    html += '</div>';
    html += '<div class="xp-progress-label">' + percent + '% Complete -- ' + current + ' of ' + total + ' steps done</div>';
    html += '</div>';

    return html;
  }

  // ---------------------------------------------------------------------------
  // UI Updates
  // ---------------------------------------------------------------------------

  function updateUnreadBadge(count) {
    if (count > 0) {
      el.inboxBadge.textContent = count;
      el.inboxBadge.style.display = 'inline';
    } else {
      el.inboxBadge.style.display = 'none';
    }
  }

  function updateUnreadCount() {
    const unread = state.messages.filter((m) => !m.read && m.status === 'inbox').length;
    updateUnreadBadge(unread);
    el.statusUnread.textContent = unread > 0 ? unread + ' unread' : 'All messages read';
  }

  function updateAgentUI() {
    // Nav agent dot
    el.agentDot.className = 'dot';
    switch (state.agentStatus) {
      case 'online':
        el.agentDot.classList.add('dot-online');
        el.agentStatusLabel.textContent = 'Online';
        el.agentStatusLabel.style.color = '#008000';
        break;
      case 'busy':
        el.agentDot.classList.add('dot-busy');
        el.agentStatusLabel.textContent = 'Busy';
        el.agentStatusLabel.style.color = '#FF8C00';
        break;
      case 'oncall':
        el.agentDot.classList.add('dot-oncall');
        el.agentStatusLabel.textContent = 'On call';
        el.agentStatusLabel.style.color = '#008000';
        el.agentStatusLabel.style.fontWeight = 'bold';
        break;
      case 'idle':
        el.agentDot.classList.add('dot-idle');
        el.agentStatusLabel.textContent = 'Idle';
        el.agentStatusLabel.style.color = '#666';
        break;
      default:
        el.agentDot.classList.add('dot-offline');
        el.agentStatusLabel.textContent = 'Offline';
        el.agentStatusLabel.style.color = '#CC0000';
    }

    // Contact popup dot
    el.cpDot.className = 'dot';
    el.cpDot.style.width = '6px';
    el.cpDot.style.height = '6px';
    if (state.agentStatus === 'online' || state.agentStatus === 'oncall') {
      el.cpDot.classList.add('dot-online');
      el.cpStatusText.textContent = state.agentStatus === 'oncall' ? 'On call' : 'Online -- Ready';
      el.cpStatusText.style.color = '#008000';
    } else if (state.agentStatus === 'busy') {
      el.cpDot.classList.add('dot-busy');
      el.cpStatusText.textContent = 'Busy';
      el.cpStatusText.style.color = '#FF8C00';
    } else {
      el.cpDot.classList.add('dot-offline');
      el.cpStatusText.textContent = 'Offline';
      el.cpStatusText.style.color = '#CC0000';
    }
  }

  function updateStatusBar() {
    if (state.wsConnected) {
      el.statusConnection.innerHTML = '<span class="online">&#9679;</span> Connected';
    } else {
      el.statusConnection.innerHTML = '<span class="connecting">&#9679;</span> Reconnecting...';
    }

    const msg = state.selectedMessageId
      ? state.messages.find((m) => m.id === state.selectedMessageId)
      : null;
    el.statusSelected.textContent = msg ? msg.title : '';
  }

  // ---------------------------------------------------------------------------
  // Call Bar
  // ---------------------------------------------------------------------------

  function showCallBar() {
    state.callTimer = 0;
    el.callBar.style.display = 'flex';
    el.callTimer.textContent = '00:00';
    callTimerInterval = setInterval(() => {
      state.callTimer++;
      el.callTimer.textContent = formatCallTimer(state.callTimer);
    }, 1000);

    // Update titlebar
    el.titlebarText.textContent = 'Sidedesk - CALL ACTIVE';
  }

  function hideCallBar() {
    el.callBar.style.display = 'none';
    if (callTimerInterval) {
      clearInterval(callTimerInterval);
      callTimerInterval = null;
    }
    el.titlebarText.textContent = 'Sidedesk - ' + folderLabel(state.currentFolder);
  }

  // ---------------------------------------------------------------------------
  // Contact Popup
  // ---------------------------------------------------------------------------

  function toggleContactPopup() {
    state.contactPopupVisible = !state.contactPopupVisible;
    if (state.contactPopupVisible) {
      // Position relative to the nav agent element
      const rect = el.navAgent.getBoundingClientRect();
      const bodyRect = document.querySelector('.ol-body').getBoundingClientRect();
      el.contactPopup.style.top = (rect.bottom - bodyRect.top + 4) + 'px';
      el.contactPopup.style.left = (rect.left - bodyRect.left) + 'px';
      el.contactPopup.style.display = 'block';
    } else {
      el.contactPopup.style.display = 'none';
    }
  }

  function hideContactPopup() {
    state.contactPopupVisible = false;
    el.contactPopup.style.display = 'none';
  }

  // ---------------------------------------------------------------------------
  // Folders
  // ---------------------------------------------------------------------------

  function folderLabel(folder) {
    switch (folder) {
      case 'inbox': return 'Inbox';
      case 'sent': return 'Sent Items';
      case 'deleted': return 'Deleted Items';
      default: return 'Inbox';
    }
  }

  function switchFolder(folder) {
    state.currentFolder = folder;
    state.selectedMessageId = null;
    clearReadingPane();

    // Update folder selection
    const folders = el.navFolders.querySelectorAll('.nav-folder');
    folders.forEach((f) => {
      f.classList.toggle('selected', f.getAttribute('data-folder') === folder);
    });

    // Update header
    el.msgListHeader.innerHTML = 'Arranged By: Date &nbsp;&#9660;';
    el.titlebarText.textContent = 'Sidedesk - ' + folderLabel(folder);

    fetchMessages();
  }

  // ---------------------------------------------------------------------------
  // Search
  // ---------------------------------------------------------------------------

  function toggleSearch() {
    const visible = el.searchBar.style.display !== 'none';
    if (visible) {
      el.searchBar.style.display = 'none';
      state.searchQuery = '';
      el.searchInput.value = '';
      renderMessageList();
    } else {
      el.searchBar.style.display = 'flex';
      el.searchInput.focus();
    }
  }

  // ---------------------------------------------------------------------------
  // Event Bindings
  // ---------------------------------------------------------------------------

  function bindEvents() {
    // Folder clicks
    el.navFolders.querySelectorAll('.nav-folder').forEach((f) => {
      f.addEventListener('click', () => {
        switchFolder(f.getAttribute('data-folder'));
      });
    });

    // Agent click -> contact popup
    el.navAgent.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleContactPopup();
    });

    // Close popup on outside click
    document.addEventListener('click', (e) => {
      if (state.contactPopupVisible && !el.contactPopup.contains(e.target) && !el.navAgent.contains(e.target)) {
        hideContactPopup();
      }
    });

    // Contact popup actions
    el.cpCallBtn.addEventListener('click', () => {
      hideContactPopup();
      if (typeof window.sidedeskCall !== 'undefined') {
        window.sidedeskCall.startCall();
      }
    });

    el.cpMsgBtn.addEventListener('click', () => {
      hideContactPopup();
      if (state.selectedMessageId) {
        el.replyTextarea.focus();
      }
    });

    // Toolbar buttons
    $('btnNew').addEventListener('click', () => {
      el.replyTextarea.value = '';
      if (el.inlineReply.style.display !== 'none') {
        el.replyTextarea.focus();
      }
    });

    $('btnReply').addEventListener('click', () => {
      if (state.selectedMessageId) {
        el.replyTextarea.focus();
      }
    });

    $('btnReplyAll').addEventListener('click', () => {
      if (state.selectedMessageId) {
        el.replyTextarea.focus();
      }
    });

    $('btnForward').addEventListener('click', () => {
      // Forward not implemented in backend; just focus reply
      if (state.selectedMessageId) {
        el.replyTextarea.focus();
      }
    });

    $('btnSendRecv').addEventListener('click', () => {
      refreshInbox();
    });

    $('btnFind').addEventListener('click', () => {
      toggleSearch();
    });

    $('btnDelete').addEventListener('click', () => {
      deleteSelected();
    });

    // Toolbar Call button
    if ($('btnToolbarCall')) {
      $('btnToolbarCall').addEventListener('click', () => {
        if (typeof window.sidedeskCall !== 'undefined') {
          window.sidedeskCall.startCall();
        }
      });
    }

    // Help menu item
    document.querySelectorAll('.xp-menu-item').forEach((item) => {
      if (item.textContent.includes('Help')) {
        item.addEventListener('click', () => {
          $('helpOverlay').style.display = 'flex';
        });
      }
    });

    // Disabled nav buttons (Calendar/Contacts) — show feedback on click
    document.querySelectorAll('.nav-disabled').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const name = btn.textContent.trim();
        showNavDisabledToast(name + ' is not available in Sidedesk.');
      });
    });

    // Help close button
    if ($('helpCloseBtn')) {
      $('helpCloseBtn').addEventListener('click', () => {
        $('helpOverlay').style.display = 'none';
      });
    }

    // Help overlay close on outside click
    if ($('helpOverlay')) {
      $('helpOverlay').addEventListener('click', (e) => {
        if (e.target === $('helpOverlay')) {
          $('helpOverlay').style.display = 'none';
        }
      });
    }

    $('btnSearchClose').addEventListener('click', () => {
      toggleSearch();
    });

    // Search input
    el.searchInput.addEventListener('input', () => {
      state.searchQuery = el.searchInput.value;
      renderMessageList();
    });

    // Reply send
    el.btnSend.addEventListener('click', sendReply);

    // Ctrl+Enter to send
    el.replyTextarea.addEventListener('keydown', (e) => {
      if (e.ctrlKey && e.key === 'Enter') {
        e.preventDefault();
        sendReply();
      }
    });

    // Attach button -> trigger file input
    el.btnAttach.addEventListener('click', () => {
      el.replyFileInput.click();
    });

    // File input change -> upload files
    el.replyFileInput.addEventListener('change', () => {
      if (el.replyFileInput.files.length > 0) {
        uploadReplyFiles(el.replyFileInput.files);
        el.replyFileInput.value = '';
      }
    });

    // Delete key
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Delete' && document.activeElement !== el.replyTextarea && document.activeElement !== el.searchInput) {
        deleteSelected();
      }
    });

    // Call bar buttons
    el.btnMute.addEventListener('click', () => {
      if (typeof window.sidedeskCall !== 'undefined') {
        window.sidedeskCall.toggleMute();
      }
    });

    el.btnEndCall.addEventListener('click', () => {
      if (typeof window.sidedeskCall !== 'undefined') {
        window.sidedeskCall.endCall();
      }
    });

    // WS keepalive ping
    setInterval(sendWSPing, 30000);
  }

  // ---------------------------------------------------------------------------
  // Initial Load
  // ---------------------------------------------------------------------------

  async function init() {
    bindEvents();
    connectWS();
    updateAgentUI();
    updateStatusBar();
    await fetchMessages();

    // Check session status
    try {
      const status = await api('GET', '/api/status');
      if (status.session && status.session.active) {
        state.callActive = true;
        state.agentStatus = 'oncall';
        showCallBar();
      } else {
        state.agentStatus = 'online';
      }
      if (status.unread !== undefined) {
        updateUnreadBadge(status.unread);
      }
      updateAgentUI();
    } catch (e) {
      // Agent may not be running
      state.agentStatus = 'offline';
      updateAgentUI();
    }
  }

  // Expose for livekit.js
  window.sidedeskApp = {
    showCallBar,
    hideCallBar,
    state,
    updateAgentUI,
    el,
  };

  // Go
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
