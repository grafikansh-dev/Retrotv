(function () {
  'use strict';

  var API_BASE = '';
  if (window.APP_CONFIG && typeof window.APP_CONFIG.apiBaseUrl === 'string') {
    API_BASE = window.APP_CONFIG.apiBaseUrl.replace(/\/+$/, '');
  }

  var RESUME_STORAGE_KEY = 'pvs_upload_resume_v1';
  var RETRY_DELAYS_MS = [2000, 4000, 8000, 12000, 16000];
  var CONTROLS_HIDE_MS = 4000;
  var SEEK_STEP_SECONDS = 10;
  var SEEK_BADGE_MS = 1100;
  var DOUBLE_TAP_MS = 320;

  // DOM references
  var listView = document.getElementById('list-view');
  var uploadBtn = document.getElementById('upload-btn');
  var listStatus = document.getElementById('list-status');
  var videoListEl = document.getElementById('video-list');

  var passwordModal = document.getElementById('password-modal');
  var passwordForm = document.getElementById('password-form');
  var passwordInput = document.getElementById('password-input');
  var passwordError = document.getElementById('password-error');
  var passwordSubmitBtn = document.getElementById('password-submit-btn');
  var passwordCancelBtn = document.getElementById('password-cancel-btn');

  var uploadModal = document.getElementById('upload-modal');
  var filePickerArea = document.getElementById('file-picker-area');
  var fileInput = document.getElementById('file-input');
  var selectFileBtn = document.getElementById('select-file-btn');
  var uploadInfo = document.getElementById('upload-info');
  var uploadFilename = document.getElementById('upload-filename');
  var progressTrack = document.getElementById('progress-track');
  var progressFill = document.getElementById('progress-fill');
  var uploadPercent = document.getElementById('upload-percent');
  var uploadSpeed = document.getElementById('upload-speed');
  var uploadEta = document.getElementById('upload-eta');
  var uploadStatus = document.getElementById('upload-status');
  var uploadNotice = document.getElementById('upload-notice');
  var uploadError = document.getElementById('upload-error');
  var pauseResumeBtn = document.getElementById('pause-resume-btn');
  var uploadCancelBtn = document.getElementById('upload-cancel-btn');

  var playerView = document.getElementById('player-view');
  var videoEl = document.getElementById('video-el');
  var seekBadge = document.getElementById('seek-badge');
  var playerMessage = document.getElementById('player-message');
  var playerControls = document.getElementById('player-controls');
  var backBtn = document.getElementById('back-btn');
  var playerTitle = document.getElementById('player-title');
  var currentTimeEl = document.getElementById('current-time');
  var seekBar = document.getElementById('seek-bar');
  var durationTimeEl = document.getElementById('duration-time');
  var playPauseBtn = document.getElementById('play-pause-btn');
  var skipBackBtn = document.getElementById('skip-back-btn');
  var skipFwdBtn = document.getElementById('skip-fwd-btn');
  var speedBtn = document.getElementById('speed-btn');
  var fullscreenBtn = document.getElementById('fullscreen-btn');

  var bottomButtons = [playPauseBtn, skipBackBtn, skipFwdBtn, speedBtn, fullscreenBtn];

  // Application state (authToken stays in memory only, never in localStorage)
  var authToken = null;
  var videos = [];
  var lastFocusedListBtn = null;
  var pushedWatchHistory = false;
  var handlingPopState = false;

  // Upload state
  var uploadState = {
    active: false,
    paused: false,
    aborted: false,
    completed: false,
    file: null,
    fingerprint: null,
    uploadId: null,
    mode: 'local',
    partSizeBytes: 8 * 1024 * 1024,
    totalParts: 0,
    uploadedMap: {},
    completedBytes: 0,
    currentXhr: null,
    retryTimer: null,
    retryCount: 0,
    speedSamples: [],
    lastUiTick: 0,
    wakeLock: null
  };

  // Player state
  var playerState = {
    open: false,
    video: null,
    playingVariant: 'original',
    remuxAttempted: false,
    remuxXhr: null,
    hideTimer: null,
    controlsVisible: true,
    seeking: false,
    speed: 1,
    pseudoFullscreen: false,
    fatalError: false,
    seekAccum: 0,
    seekTimer: null,
    lastTapTime: 0,
    lastTapSide: '',
    singleTapTimer: null
  };

  // --- Helpers ---

  function apiUrl(path) {
    return API_BASE + path;
  }

  function hasClass(el, name) {
    return el && (' ' + el.className + ' ').indexOf(' ' + name + ' ') !== -1;
  }

  function addClass(el, name) {
    if (el && !hasClass(el, name)) {
      el.className = el.className ? el.className + ' ' + name : name;
    }
  }

  function removeClass(el, name) {
    if (!el) return;
    el.className = (' ' + el.className + ' ')
      .replace(new RegExp(' ' + name + ' ', 'g'), ' ')
      .replace(/^\s+|\s+$/g, '');
  }

  function show(el) {
    removeClass(el, 'hidden');
  }

  function hide(el) {
    addClass(el, 'hidden');
  }

  function setText(el, text) {
    if (el) {
      el.textContent = text === null || text === undefined ? '' : String(text);
    }
  }

  function formatTime(seconds) {
    if (typeof seconds !== 'number' || !isFinite(seconds) || seconds < 0) {
      return '00:00';
    }
    var total = Math.floor(seconds);
    var hrs = Math.floor(total / 3600);
    var mins = Math.floor((total % 3600) / 60);
    var secs = total % 60;
    var mm = mins < 10 ? '0' + mins : String(mins);
    var ss = secs < 10 ? '0' + secs : String(secs);
    if (hrs > 0) {
      return hrs + ':' + mm + ':' + ss;
    }
    return mm + ':' + ss;
  }

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(2) + ' GB';
    if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + ' MB';
    if (bytes >= 1024) return (bytes / 1024).toFixed(0) + ' KB';
    return bytes + ' B';
  }

  function formatEta(seconds) {
    if (!isFinite(seconds) || seconds <= 0) return '';
    var s = Math.ceil(seconds);
    if (s < 60) return s + 's left';
    var m = Math.floor(s / 60);
    var rs = s % 60;
    if (m < 60) return m + 'm ' + rs + 's left';
    var h = Math.floor(m / 60);
    var rm = m % 60;
    return h + 'h ' + rm + 'm left';
  }

  function parseJsonSafe(text) {
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch (e) {
      return null;
    }
  }

  function requestJson(method, url, body, useAuth, callback) {
    var xhr = new XMLHttpRequest();
    xhr.open(method, url, true);
    xhr.setRequestHeader('Accept', 'application/json');
    if (body !== null && body !== undefined) {
      xhr.setRequestHeader('Content-Type', 'application/json');
    }
    if (useAuth && authToken) {
      xhr.setRequestHeader('Authorization', 'Bearer ' + authToken);
    }
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4) return;
      var data = parseJsonSafe(xhr.responseText);
      if (xhr.status >= 200 && xhr.status < 300) {
        callback(null, data, xhr.status);
      } else {
        var msg = (data && data.error) ? data.error : 'Network error.';
        if (xhr.status === 0) {
          msg = 'Network connection lost.';
        }
        callback({ status: xhr.status, message: msg, data: data }, data, xhr.status);
      }
    };
    xhr.send(body !== null && body !== undefined ? JSON.stringify(body) : null);
    return xhr;
  }

  function getResumeRecord(fingerprint) {
    try {
      if (!window.localStorage) return null;
      var raw = window.localStorage.getItem(RESUME_STORAGE_KEY);
      if (!raw) return null;
      var parsed = parseJsonSafe(raw);
      if (!parsed || parsed.fingerprint !== fingerprint) return null;
      return parsed;
    } catch (e) {
      return null;
    }
  }

  function saveResumeRecord(record) {
    try {
      if (window.localStorage) {
        window.localStorage.setItem(RESUME_STORAGE_KEY, JSON.stringify(record));
      }
    } catch (e) {}
  }

  function clearResumeRecord() {
    try {
      if (window.localStorage) {
        window.localStorage.removeItem(RESUME_STORAGE_KEY);
      }
    } catch (e) {}
  }

  function fileFingerprint(file) {
    return file.name + '|' + file.size + '|' + (file.lastModified || 0);
  }

  function acquireWakeLock() {
    try {
      if (navigator.wakeLock && typeof navigator.wakeLock.request === 'function') {
        navigator.wakeLock.request('screen').then(function (lock) {
          uploadState.wakeLock = lock;
        }, function () {});
      }
    } catch (e) {}
  }

  function releaseWakeLock() {
    try {
      if (uploadState.wakeLock && typeof uploadState.wakeLock.release === 'function') {
        uploadState.wakeLock.release();
      }
    } catch (e) {}
    uploadState.wakeLock = null;
  }

  function getVideoIdFromHash() {
    var h = window.location.hash || '';
    if (h.indexOf('#watch=') === 0) {
      try {
        return decodeURIComponent(h.slice(7));
      } catch (e) {
        return h.slice(7);
      }
    }
    return null;
  }

  function findVideoById(id) {
    if (!id) return null;
    for (var i = 0; i < videos.length; i++) {
      if (videos[i].id === id) return videos[i];
    }
    return null;
  }

  function indexOfButton(btn) {
    for (var i = 0; i < bottomButtons.length; i++) {
      if (bottomButtons[i] === btn) return i;
    }
    return -1;
  }

  // --- Video List ---

  function renderVideoList() {
    while (videoListEl.firstChild) {
      videoListEl.removeChild(videoListEl.firstChild);
    }

    if (videos.length === 0) {
      setText(listStatus, 'No videos uploaded.');
      show(listStatus);
      return;
    }

    hide(listStatus);
    var frag = document.createDocumentFragment();

    for (var i = 0; i < videos.length; i++) {
      (function (video, index) {
        var li = document.createElement('li');
        li.className = 'video-item';

        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'video-btn';
        btn.setAttribute('data-index', String(index));
        btn.textContent = video.filename;

        btn.onclick = function () {
          lastFocusedListBtn = btn;
          openPlayer(video, true);
        };

        btn.onkeydown = function (ev) {
          var code = ev.keyCode || ev.which;
          if (code === 40 && li.nextSibling) {
            ev.preventDefault();
            var nextBtn = li.nextSibling.getElementsByTagName('button')[0];
            if (nextBtn) nextBtn.focus();
          } else if (code === 38) {
            ev.preventDefault();
            if (li.previousSibling) {
              var prevBtn = li.previousSibling.getElementsByTagName('button')[0];
              if (prevBtn) prevBtn.focus();
            } else {
              uploadBtn.focus();
            }
          }
        };

        li.appendChild(btn);
        frag.appendChild(li);
      })(videos[i], i);
    }

    videoListEl.appendChild(frag);
  }

  uploadBtn.onkeydown = function (ev) {
    var code = ev.keyCode || ev.which;
    if (code === 40) {
      var firstBtn = videoListEl.getElementsByTagName('button')[0];
      if (firstBtn) {
        ev.preventDefault();
        firstBtn.focus();
      }
    }
  };

  function loadVideos() {
    requestJson('GET', apiUrl('/api/videos'), null, false, function (err, data) {
      if (err || !data || !data.videos) {
        setText(listStatus, 'Could not load videos.');
        show(listStatus);
        return;
      }
      videos = data.videos;
      renderVideoList();

      // If opened directly with #watch=<id>, open that video immediately
      var hashVideoId = getVideoIdFromHash();
      if (hashVideoId && !playerState.open) {
        var match = findVideoById(hashVideoId);
        if (match) {
          openPlayer(match, false);
        }
      }
    });
  }

  function updateVideoInList(updated) {
    if (!updated) return;
    for (var i = 0; i < videos.length; i++) {
      if (videos[i].id === updated.id) {
        videos[i] = updated;
        return;
      }
    }
    videos.unshift(updated);
    renderVideoList();
  }

  // --- Password Flow ---

  function openPasswordModal() {
    passwordInput.value = '';
    setText(passwordError, '');
    hide(passwordError);
    passwordSubmitBtn.disabled = false;
    show(passwordModal);
    try {
      passwordInput.focus();
    } catch (e) {}
  }

  function closePasswordModal() {
    hide(passwordModal);
    passwordInput.value = '';
    try {
      uploadBtn.focus();
    } catch (e) {}
  }

  passwordForm.onsubmit = function (ev) {
    ev.preventDefault();
    var value = passwordInput.value;
    if (!value) {
      setText(passwordError, 'Enter the upload password.');
      show(passwordError);
      return;
    }

    passwordSubmitBtn.disabled = true;
    hide(passwordError);

    requestJson('POST', apiUrl('/api/auth/verify'), { password: value }, false, function (err, data) {
      passwordSubmitBtn.disabled = false;
      if (err || !data || !data.token) {
        setText(passwordError, err ? err.message : 'Incorrect password.');
        show(passwordError);
        passwordInput.select();
        return;
      }
      authToken = data.token;
      passwordInput.value = '';
      hide(passwordModal);
      openUploadModal();
    });
  };

  passwordCancelBtn.onclick = closePasswordModal;

  uploadBtn.onclick = function () {
    if (authToken) {
      openUploadModal();
    } else {
      openPasswordModal();
    }
  };

  // --- Upload Flow ---

  function resetUploadUi() {
    fileInput.value = '';
    show(filePickerArea);
    selectFileBtn.disabled = false;
    hide(uploadInfo);
    hide(uploadError);
    hide(pauseResumeBtn);
    hide(uploadNotice);
    setText(uploadFilename, '');
    setText(uploadPercent, '0%');
    setText(uploadSpeed, '');
    setText(uploadEta, '');
    setText(uploadStatus, '');
    setText(uploadError, '');
    progressFill.style.width = '0%';
    progressTrack.setAttribute('aria-valuenow', '0');
    setText(uploadCancelBtn, 'Close');
  }

  function openUploadModal() {
    if (!uploadState.active && !uploadState.paused) {
      resetUploadUi();
    }
    show(uploadModal);
    try {
      if (!hasClass(filePickerArea, 'hidden')) {
        selectFileBtn.focus();
      } else {
        pauseResumeBtn.focus();
      }
    } catch (e) {}
  }

  function closeUploadModal() {
    hide(uploadModal);
    try {
      uploadBtn.focus();
    } catch (e) {}
  }

  function showUploadError(msg) {
    setText(uploadError, msg);
    show(uploadError);
  }

  function updateProgressUi(inFlightBytes, force) {
    var now = new Date().getTime();
    if (!force && now - uploadState.lastUiTick < 200) return;
    uploadState.lastUiTick = now;

    var file = uploadState.file;
    if (!file || file.size <= 0) return;

    var totalUploaded = uploadState.completedBytes + (inFlightBytes || 0);
    if (totalUploaded > file.size) totalUploaded = file.size;

    var pct = Math.floor((totalUploaded / file.size) * 100);
    progressFill.style.width = pct + '%';
    progressTrack.setAttribute('aria-valuenow', String(pct));
    setText(uploadPercent, pct + '%');

    if (uploadState.active && !uploadState.paused) {
      uploadState.speedSamples.push({ t: now, b: totalUploaded });
      while (uploadState.speedSamples.length > 2 && now - uploadState.speedSamples[0].t > 6000) {
        uploadState.speedSamples.shift();
      }
      if (uploadState.speedSamples.length >= 2) {
        var first = uploadState.speedSamples[0];
        var last = uploadState.speedSamples[uploadState.speedSamples.length - 1];
        var dt = (last.t - first.t) / 1000;
        var db = last.b - first.b;
        if (dt > 0.25 && db > 0) {
          var speed = db / dt;
          var remaining = (file.size - totalUploaded) / speed;
          setText(uploadSpeed, formatBytes(speed) + '/s');
          setText(uploadEta, formatEta(remaining));
        }
      }
    }
  }

  function recomputeCompletedBytes() {
    var sum = 0;
    for (var key in uploadState.uploadedMap) {
      if (Object.prototype.hasOwnProperty.call(uploadState.uploadedMap, key)) {
        sum += uploadState.uploadedMap[key];
      }
    }
    uploadState.completedBytes = sum;
  }

  function findNextMissingPart() {
    for (var p = 1; p <= uploadState.totalParts; p++) {
      if (!uploadState.uploadedMap[p]) {
        return p;
      }
    }
    return null;
  }

  function startFileUpload(file) {
    var lower = file.name.toLowerCase();
    var validExt = lower.slice(-4) === '.mp4' || lower.slice(-4) === '.mkv';
    if (!validExt) {
      showUploadError('Only MP4 and MKV files are supported.');
      return;
    }
    if (!file.size || file.size <= 0) {
      showUploadError('Selected file is empty.');
      return;
    }

    hide(uploadError);
    hide(filePickerArea);
    show(uploadInfo);
    show(uploadNotice);
    show(pauseResumeBtn);
    setText(pauseResumeBtn, 'Pause');
    setText(uploadCancelBtn, 'Cancel Upload');
    setText(uploadFilename, file.name + ' (' + formatBytes(file.size) + ')');
    setText(uploadStatus, 'Starting upload...');
    setText(uploadSpeed, '');
    setText(uploadEta, '');
    setText(uploadPercent, '0%');
    progressFill.style.width = '0%';
    progressTrack.setAttribute('aria-valuenow', '0');

    uploadState.active = true;
    uploadState.paused = false;
    uploadState.aborted = false;
    uploadState.completed = false;
    uploadState.file = file;
    uploadState.fingerprint = fileFingerprint(file);
    uploadState.uploadId = null;
    uploadState.uploadedMap = {};
    uploadState.completedBytes = 0;
    uploadState.retryCount = 0;
    uploadState.speedSamples = [];
    uploadState.lastUiTick = 0;

    acquireWakeLock();

    var saved = getResumeRecord(uploadState.fingerprint);
    if (saved && saved.uploadId) {
      setText(uploadStatus, 'Checking previous upload...');
      requestJson('GET', apiUrl('/api/uploads/' + encodeURIComponent(saved.uploadId) + '/parts'), null, true, function (err, data) {
        if (uploadState.aborted) return;
        if (!err && data && data.uploadId && data.sizeBytes === file.size) {
          uploadState.uploadId = data.uploadId;
          uploadState.mode = data.mode;
          uploadState.partSizeBytes = data.partSizeBytes;
          uploadState.totalParts = data.totalParts;
          uploadState.uploadedMap = {};
          var parts = data.parts || [];
          for (var i = 0; i < parts.length; i++) {
            uploadState.uploadedMap[parts[i].partNumber] = parts[i].size;
          }
          recomputeCompletedBytes();
          updateProgressUi(0, true);
          var pct = Math.floor((uploadState.completedBytes / file.size) * 100);
          setText(uploadStatus, pct > 0 ? 'Resuming upload from ' + pct + '%...' : 'Uploading...');
          uploadNextPart();
          return;
        }
        clearResumeRecord();
        if (err && err.status === 401) {
          handleAuthExpired();
          return;
        }
        initNewUpload(file);
      });
    } else {
      initNewUpload(file);
    }
  }

  function handleAuthExpired() {
    authToken = null;
    uploadState.active = false;
    uploadState.paused = false;
    releaseWakeLock();
    hide(uploadModal);
    openPasswordModal();
    setText(passwordError, 'Session expired. Enter password again to resume.');
    show(passwordError);
  }

  function initNewUpload(file) {
    requestJson(
      'POST',
      apiUrl('/api/uploads/init'),
      { filename: file.name, sizeBytes: file.size },
      true,
      function (err, data) {
        if (uploadState.aborted) return;
        if (err) {
          if (err.status === 401) {
            handleAuthExpired();
            return;
          }
          uploadState.active = false;
          releaseWakeLock();
          show(filePickerArea);
          hide(pauseResumeBtn);
          hide(uploadNotice);
          setText(uploadCancelBtn, 'Close');
          setText(uploadStatus, 'Upload failed.');
          showUploadError(err.message);
          return;
        }

        uploadState.uploadId = data.uploadId;
        uploadState.mode = data.mode;
        uploadState.partSizeBytes = data.partSizeBytes;
        uploadState.totalParts = data.totalParts;
        uploadState.uploadedMap = {};
        uploadState.completedBytes = 0;

        saveResumeRecord({
          fingerprint: uploadState.fingerprint,
          uploadId: data.uploadId,
          mode: data.mode,
          partSizeBytes: data.partSizeBytes,
          totalParts: data.totalParts
        });

        setText(uploadStatus, 'Uploading...');
        uploadNextPart();
      }
    );
  }

  function uploadNextPart() {
    if (uploadState.aborted || uploadState.paused || !uploadState.active) return;

    var partNumber = findNextMissingPart();
    if (partNumber === null) {
      finalizeUpload();
      return;
    }

    var start = (partNumber - 1) * uploadState.partSizeBytes;
    var end = Math.min(start + uploadState.partSizeBytes, uploadState.file.size);
    var blob = uploadState.file.slice(start, end);

    if (uploadState.mode === 'r2') {
      uploadState.currentXhr = requestJson(
        'POST',
        apiUrl('/api/uploads/' + encodeURIComponent(uploadState.uploadId) + '/presign'),
        { partNumber: partNumber },
        true,
        function (err, data) {
          uploadState.currentXhr = null;
          if (uploadState.aborted || uploadState.paused) return;
          if (err) {
            if (err.status === 401) {
              handleAuthExpired();
              return;
            }
            schedulePartRetry(err.message);
            return;
          }
          sendPartBlob(data.url, blob, partNumber, false);
        }
      );
    } else {
      var url = apiUrl(
        '/api/uploads/' + encodeURIComponent(uploadState.uploadId) + '/part/' + partNumber
      );
      sendPartBlob(url, blob, partNumber, true);
    }
  }

  function sendPartBlob(url, blob, partNumber, sendAuthHeader) {
    var xhr = new XMLHttpRequest();
    uploadState.currentXhr = xhr;
    xhr.open('PUT', url, true);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    if (sendAuthHeader && authToken) {
      xhr.setRequestHeader('Authorization', 'Bearer ' + authToken);
    }

    if (xhr.upload) {
      xhr.upload.onprogress = function (ev) {
        if (ev.lengthComputable) {
          updateProgressUi(ev.loaded, false);
        }
      };
    }

    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4) return;
      if (uploadState.currentXhr === xhr) {
        uploadState.currentXhr = null;
      }
      if (uploadState.aborted || uploadState.paused) return;

      if (xhr.status >= 200 && xhr.status < 300) {
        uploadState.retryCount = 0;
        uploadState.uploadedMap[partNumber] = blob.size;
        recomputeCompletedBytes();
        updateProgressUi(0, true);
        setText(uploadStatus, 'Uploading...');
        uploadNextPart();
      } else if (xhr.status === 401 && sendAuthHeader) {
        handleAuthExpired();
      } else {
        var parsed = parseJsonSafe(xhr.responseText);
        var msg = (parsed && parsed.error) ? parsed.error : 'Upload interrupted.';
        schedulePartRetry(msg);
      }
    };

    xhr.send(blob);
  }

  function schedulePartRetry(reason) {
    if (uploadState.aborted || uploadState.paused) return;
    if (uploadState.retryCount < RETRY_DELAYS_MS.length) {
      var delay = RETRY_DELAYS_MS[uploadState.retryCount];
      uploadState.retryCount += 1;
      setText(
        uploadStatus,
        reason + ' Retrying in ' + Math.round(delay / 1000) + 's...'
      );
      setText(uploadSpeed, '');
      setText(uploadEta, '');
      uploadState.speedSamples = [];
      uploadState.retryTimer = window.setTimeout(function () {
        uploadState.retryTimer = null;
        if (!uploadState.aborted && !uploadState.paused && uploadState.active) {
          setText(uploadStatus, 'Uploading...');
          uploadNextPart();
        }
      }, delay);
    } else {
      uploadState.paused = true;
      setText(pauseResumeBtn, 'Resume');
      setText(uploadStatus, 'Paused after network error. Tap Resume to continue.');
      setText(uploadSpeed, '');
      setText(uploadEta, '');
      showUploadError(reason);
    }
  }

  function finalizeUpload() {
    setText(uploadStatus, 'Finalizing upload...');
    setText(uploadSpeed, '');
    setText(uploadEta, '');
    hide(pauseResumeBtn);

    requestJson(
      'POST',
      apiUrl('/api/uploads/' + encodeURIComponent(uploadState.uploadId) + '/complete'),
      {},
      true,
      function (err, data) {
        if (uploadState.aborted) return;
        if (err) {
          if (err.status === 401) {
            handleAuthExpired();
            return;
          }
          uploadState.paused = true;
          show(pauseResumeBtn);
          setText(pauseResumeBtn, 'Retry');
          setText(uploadStatus, 'Could not finalize upload.');
          showUploadError(err.message);
          return;
        }

        clearResumeRecord();
        uploadState.active = false;
        uploadState.paused = false;
        uploadState.completed = true;
        releaseWakeLock();

        progressFill.style.width = '100%';
        progressTrack.setAttribute('aria-valuenow', '100');
        setText(uploadPercent, '100%');
        setText(uploadStatus, 'Upload complete.');
        hide(uploadNotice);
        hide(pauseResumeBtn);
        show(filePickerArea);
        fileInput.value = '';
        setText(uploadCancelBtn, 'Close');

        if (data && data.video) {
          updateVideoInList(data.video);
        } else {
          loadVideos();
        }
      }
    );
  }

  selectFileBtn.onclick = function () {
    fileInput.click();
  };

  fileInput.onchange = function () {
    var files = fileInput.files;
    if (files && files.length > 0) {
      startFileUpload(files[0]);
    }
  };

  pauseResumeBtn.onclick = function () {
    if (!uploadState.active) return;
    if (uploadState.paused) {
      uploadState.paused = false;
      uploadState.retryCount = 0;
      uploadState.speedSamples = [];
      hide(uploadError);
      setText(pauseResumeBtn, 'Pause');
      setText(uploadStatus, 'Resuming upload...');
      uploadNextPart();
    } else {
      uploadState.paused = true;
      if (uploadState.retryTimer) {
        window.clearTimeout(uploadState.retryTimer);
        uploadState.retryTimer = null;
      }
      if (uploadState.currentXhr) {
        uploadState.currentXhr.abort();
        uploadState.currentXhr = null;
      }
      setText(pauseResumeBtn, 'Resume');
      setText(uploadStatus, 'Upload paused.');
      setText(uploadSpeed, '');
      setText(uploadEta, '');
    }
  };

  uploadCancelBtn.onclick = function () {
    if (!uploadState.active) {
      closeUploadModal();
      return;
    }

    uploadState.aborted = true;
    uploadState.active = false;
    uploadState.paused = false;
    if (uploadState.retryTimer) {
      window.clearTimeout(uploadState.retryTimer);
      uploadState.retryTimer = null;
    }
    if (uploadState.currentXhr) {
      uploadState.currentXhr.abort();
      uploadState.currentXhr = null;
    }
    releaseWakeLock();

    var abortId = uploadState.uploadId;
    clearResumeRecord();
    if (abortId && authToken) {
      requestJson('POST', apiUrl('/api/uploads/' + encodeURIComponent(abortId) + '/abort'), {}, true, function () {});
    }
    resetUploadUi();
    closeUploadModal();
  };

  window.addEventListener('online', function () {
    if (uploadState.active && uploadState.paused) {
      setText(uploadStatus, 'Connection restored. Tap Resume to continue.');
    }
  }, false);

  window.onbeforeunload = function (ev) {
    if (uploadState.active && !uploadState.paused) {
      var msg = 'An upload is still in progress.';
      if (ev) ev.returnValue = msg;
      return msg;
    }
  };

  // --- Video Player ---

  function showPlayerMessage(text, isError) {
    setText(playerMessage, text);
    if (isError) {
      addClass(playerMessage, 'player-message-error');
    } else {
      removeClass(playerMessage, 'player-message-error');
    }
    show(playerMessage);
  }

  function hidePlayerMessage() {
    hide(playerMessage);
    removeClass(playerMessage, 'player-message-error');
    setText(playerMessage, '');
  }

  function clearSeekBadge() {
    if (playerState.seekTimer) {
      window.clearTimeout(playerState.seekTimer);
      playerState.seekTimer = null;
    }
    playerState.seekAccum = 0;
    hide(seekBadge);
    removeClass(seekBadge, 'seek-badge-left');
    removeClass(seekBadge, 'seek-badge-right');
    setText(seekBadge, '');
  }

  function flashSeekBadge(deltaSeconds) {
    // Accumulate consecutive Left/Right presses in the same direction like YouTube TV
    if (
      (deltaSeconds < 0 && playerState.seekAccum < 0) ||
      (deltaSeconds > 0 && playerState.seekAccum > 0)
    ) {
      playerState.seekAccum += deltaSeconds;
    } else {
      playerState.seekAccum = deltaSeconds;
    }

    var label = playerState.seekAccum > 0
      ? '+' + playerState.seekAccum + 's'
      : playerState.seekAccum + 's';

    setText(seekBadge, label);
    if (playerState.seekAccum < 0) {
      addClass(seekBadge, 'seek-badge-left');
      removeClass(seekBadge, 'seek-badge-right');
    } else {
      addClass(seekBadge, 'seek-badge-right');
      removeClass(seekBadge, 'seek-badge-left');
    }
    show(seekBadge);

    if (playerState.seekTimer) {
      window.clearTimeout(playerState.seekTimer);
    }
    playerState.seekTimer = window.setTimeout(function () {
      playerState.seekTimer = null;
      playerState.seekAccum = 0;
      hide(seekBadge);
    }, SEEK_BADGE_MS);
  }

  function clearHideTimer() {
    if (playerState.hideTimer) {
      window.clearTimeout(playerState.hideTimer);
      playerState.hideTimer = null;
    }
  }

  function focusPlayerStage() {
    try {
      playerView.focus();
    } catch (e) {}
  }

  function scheduleHideControls() {
    clearHideTimer();
    if (!playerState.open || videoEl.paused || playerState.seeking || playerState.fatalError) {
      return;
    }
    playerState.hideTimer = window.setTimeout(function () {
      if (playerState.open && !videoEl.paused && !playerState.seeking && !playerState.fatalError) {
        hideControls();
      }
    }, CONTROLS_HIDE_MS);
  }

  function showControls(resetTimer) {
    playerState.controlsVisible = true;
    removeClass(playerControls, 'controls-hidden');
    if (resetTimer !== false) {
      scheduleHideControls();
    }
  }

  function hideControls() {
    playerState.controlsVisible = false;
    addClass(playerControls, 'controls-hidden');
    clearHideTimer();
    // Return focus to player stage so Left/Right always seek immediately like YouTube TV
    focusPlayerStage();
  }

  function updatePlayPauseLabel() {
    if (videoEl.paused) {
      setText(playPauseBtn, 'Play');
      playPauseBtn.setAttribute('aria-label', 'Play');
    } else {
      setText(playPauseBtn, 'Pause');
      playPauseBtn.setAttribute('aria-label', 'Pause');
    }
  }

  function applyPlaybackSpeed(rate) {
    playerState.speed = rate === 2 ? 2 : 1;
    try {
      if ('playbackRate' in videoEl) {
        videoEl.playbackRate = playerState.speed;
      }
    } catch (e) {
      playerState.speed = 1;
    }
    var label = playerState.speed + 'x';
    setText(speedBtn, label);
    speedBtn.setAttribute('aria-label', 'Playback speed ' + label);
    if (playerState.speed === 2) {
      addClass(speedBtn, 'btn-control-active');
    } else {
      removeClass(speedBtn, 'btn-control-active');
    }
  }

  function isFullscreenActive() {
    return Boolean(
      document.fullscreenElement ||
      document.webkitFullscreenElement ||
      document.mozFullScreenElement ||
      document.msFullscreenElement ||
      playerState.pseudoFullscreen
    );
  }

  function updateFullscreenLabel() {
    if (isFullscreenActive()) {
      setText(fullscreenBtn, 'Exit Fullscreen');
      fullscreenBtn.setAttribute('aria-label', 'Exit fullscreen');
    } else {
      setText(fullscreenBtn, 'Fullscreen');
      fullscreenBtn.setAttribute('aria-label', 'Fullscreen');
    }
  }

  function enterFullscreen() {
    var el = playerView;
    try {
      if (el.requestFullscreen) {
        var p = el.requestFullscreen();
        if (p && typeof p.catch === 'function') {
          p.catch(function () {
            playerState.pseudoFullscreen = true;
            updateFullscreenLabel();
          });
        }
        return;
      }
      if (el.webkitRequestFullscreen) {
        el.webkitRequestFullscreen();
        return;
      }
      if (el.mozRequestFullScreen) {
        el.mozRequestFullScreen();
        return;
      }
      if (el.msRequestFullscreen) {
        el.msRequestFullscreen();
        return;
      }
      if (typeof videoEl.webkitEnterFullscreen === 'function') {
        videoEl.webkitEnterFullscreen();
        return;
      }
    } catch (e) {}
    playerState.pseudoFullscreen = true;
    updateFullscreenLabel();
  }

  function exitFullscreen() {
    playerState.pseudoFullscreen = false;
    try {
      if (document.exitFullscreen && document.fullscreenElement) {
        document.exitFullscreen();
      } else if (document.webkitExitFullscreen && document.webkitFullscreenElement) {
        document.webkitExitFullscreen();
      } else if (document.mozCancelFullScreen && document.mozFullScreenElement) {
        document.mozCancelFullScreen();
      } else if (document.msExitFullscreen && document.msFullscreenElement) {
        document.msExitFullscreen();
      } else if (typeof videoEl.webkitExitFullscreen === 'function' && videoEl.webkitDisplayingFullscreen) {
        videoEl.webkitExitFullscreen();
      }
    } catch (e) {}
    updateFullscreenLabel();
  }

  function toggleFullscreen() {
    if (isFullscreenActive()) {
      exitFullscreen();
    } else {
      enterFullscreen();
    }
    scheduleHideControls();
  }

  function syncTimeUi() {
    var cur = videoEl.currentTime || 0;
    var dur = videoEl.duration;
    setText(currentTimeEl, formatTime(cur));
    if (isFinite(dur) && dur > 0) {
      setText(durationTimeEl, formatTime(dur));
      if (!playerState.seeking) {
        seekBar.value = String(Math.round((cur / dur) * 1000));
      }
    } else {
      setText(durationTimeEl, '00:00');
      if (!playerState.seeking) {
        seekBar.value = '0';
      }
    }
  }

  function canPlayMkvDirectly() {
    if (typeof videoEl.canPlayType !== 'function') return false;
    var res = videoEl.canPlayType('video/x-matroska');
    return res === 'probably' || res === 'maybe';
  }

  function startPlaybackSource(url, variant) {
    playerState.playingVariant = variant;
    playerState.fatalError = false;
    hidePlayerMessage();
    videoEl.src = apiUrl(url);
    videoEl.load();
    applyPlaybackSpeed(playerState.speed);
    try {
      var playPromise = videoEl.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(function () {
          updatePlayPauseLabel();
          showControls(false);
        });
      }
    } catch (e) {
      updatePlayPauseLabel();
      showControls(false);
    }
  }

  function requestLosslessRemux(video) {
    if (playerState.remuxAttempted) {
      playerState.fatalError = true;
      showPlayerMessage('This video format is not supported by your browser.', true);
      showControls(false);
      return;
    }
    playerState.remuxAttempted = true;
    showPlayerMessage('Preparing compatible MP4...', false);
    showControls(false);

    playerState.remuxXhr = requestJson(
      'POST',
      apiUrl('/api/videos/' + encodeURIComponent(video.id) + '/remux'),
      {},
      false,
      function (err, data) {
        playerState.remuxXhr = null;
        if (!playerState.open || !playerState.video || playerState.video.id !== video.id) {
          return;
        }
        if (!err && data && data.video) {
          updateVideoInList(data.video);
          playerState.video = data.video;
          if (data.video.remuxStatus === 'ready' && data.video.remuxStreamUrl) {
            startPlaybackSource(data.video.remuxStreamUrl, 'mp4');
            return;
          }
          playerState.fatalError = true;
          showPlayerMessage(
            data.video.remuxError || 'This video format is not supported by your browser.',
            true
          );
          showControls(false);
          return;
        }

        playerState.fatalError = true;
        showPlayerMessage(
          (err && err.message) ? err.message : 'This video format is not supported by your browser.',
          true
        );
        showControls(false);
      }
    );
  }

  function openPlayer(video, pushHistory) {
    playerState.open = true;
    playerState.video = video;
    playerState.remuxAttempted = false;
    playerState.fatalError = false;
    playerState.seeking = false;
    playerState.speed = 1;
    playerState.pseudoFullscreen = false;

    clearSeekBadge();
    setText(playerTitle, video.filename);
    setText(currentTimeEl, '00:00');
    setText(durationTimeEl, '00:00');
    seekBar.value = '0';
    applyPlaybackSpeed(1);
    updateFullscreenLabel();
    updatePlayPauseLabel();
    hidePlayerMessage();

    hide(listView);
    show(playerView);
    showControls(false);

    // Push browser history entry so Back/Forward work just like YouTube
    if (pushHistory && !handlingPopState && window.history && typeof window.history.pushState === 'function') {
      try {
        window.history.pushState({ view: 'player', videoId: video.id }, '', '#watch=' + encodeURIComponent(video.id));
        pushedWatchHistory = true;
      } catch (e) {}
    }

    if (video.extension === 'mkv') {
      if (canPlayMkvDirectly()) {
        startPlaybackSource(video.streamUrl, 'original');
      } else if (video.remuxStatus === 'ready' && video.remuxStreamUrl) {
        startPlaybackSource(video.remuxStreamUrl, 'mp4');
      } else {
        requestLosslessRemux(video);
      }
    } else {
      startPlaybackSource(video.streamUrl, 'original');
    }

    // Focus the stage by default so remote Left/Right immediately skip -10s/+10s like YouTube TV
    focusPlayerStage();
  }

  function closePlayerUi() {
    if (!playerState.open) return;
    playerState.open = false;
    clearHideTimer();
    clearSeekBadge();
    if (playerState.singleTapTimer) {
      window.clearTimeout(playerState.singleTapTimer);
      playerState.singleTapTimer = null;
    }

    if (playerState.remuxXhr) {
      playerState.remuxXhr.abort();
      playerState.remuxXhr = null;
    }

    if (isFullscreenActive()) {
      exitFullscreen();
    }

    try {
      videoEl.pause();
      videoEl.removeAttribute('src');
      videoEl.load();
    } catch (e) {}

    hidePlayerMessage();
    hide(playerView);
    show(listView);
    playerState.video = null;

    if (lastFocusedListBtn) {
      try {
        lastFocusedListBtn.focus();
      } catch (e) {}
    }
  }

  function goBackFromPlayer() {
    if (!playerState.open) return;
    if (pushedWatchHistory && window.history && typeof window.history.back === 'function') {
      window.history.back();
      return;
    }
    if (window.location.hash && window.history && typeof window.history.replaceState === 'function') {
      try {
        window.history.replaceState({ view: 'list' }, '', window.location.pathname + window.location.search);
      } catch (e) {}
    }
    closePlayerUi();
  }

  // Handle browser Back and Forward buttons just like YouTube
  window.addEventListener('popstate', function () {
    handlingPopState = true;
    try {
      var hashVideoId = getVideoIdFromHash();
      if (hashVideoId) {
        var match = findVideoById(hashVideoId);
        if (match && (!playerState.open || !playerState.video || playerState.video.id !== match.id)) {
          openPlayer(match, false);
        }
      } else {
        pushedWatchHistory = false;
        closePlayerUi();
      }
    } finally {
      handlingPopState = false;
    }
  }, false);

  function togglePlayPause() {
    if (!playerState.open || playerState.fatalError) return;
    if (videoEl.paused) {
      try {
        var p = videoEl.play();
        if (p && typeof p.catch === 'function') {
          p.catch(function () {});
        }
      } catch (e) {}
    } else {
      videoEl.pause();
    }
    showControls(true);
  }

  function skipBy(deltaSeconds, showHudBadge) {
    if (!playerState.open || playerState.fatalError) return;
    var dur = videoEl.duration;
    var next = (videoEl.currentTime || 0) + deltaSeconds;
    if (next < 0) next = 0;
    if (isFinite(dur) && dur > 0 && next > dur) next = dur;
    try {
      videoEl.currentTime = next;
    } catch (e) {}
    syncTimeUi();
    if (showHudBadge) {
      flashSeekBadge(deltaSeconds);
    }
    showControls(true);
  }

  // Player DOM events
  backBtn.onclick = goBackFromPlayer;
  playPauseBtn.onclick = togglePlayPause;
  skipBackBtn.onclick = function () { skipBy(-SEEK_STEP_SECONDS, true); };
  skipFwdBtn.onclick = function () { skipBy(SEEK_STEP_SECONDS, true); };
  speedBtn.onclick = function () {
    applyPlaybackSpeed(playerState.speed === 1 ? 2 : 1);
    showControls(true);
  };
  fullscreenBtn.onclick = toggleFullscreen;

  seekBar.onmousedown = function () {
    playerState.seeking = true;
    clearHideTimer();
  };
  seekBar.ontouchstart = function () {
    playerState.seeking = true;
    clearHideTimer();
  };
  seekBar.oninput = function () {
    playerState.seeking = true;
    var dur = videoEl.duration;
    if (isFinite(dur) && dur > 0) {
      var preview = (Number(seekBar.value) / 1000) * dur;
      setText(currentTimeEl, formatTime(preview));
    }
    clearHideTimer();
  };
  seekBar.onchange = function () {
    var dur = videoEl.duration;
    if (isFinite(dur) && dur > 0) {
      var target = (Number(seekBar.value) / 1000) * dur;
      try {
        videoEl.currentTime = target;
      } catch (e) {}
    }
    playerState.seeking = false;
    syncTimeUi();
    scheduleHideControls();
  };

  // YouTube-style tap/double-tap on mobile + click on desktop
  videoEl.onclick = function (ev) {
    if (!playerState.open) return;
    var now = new Date().getTime();
    var rect = videoEl.getBoundingClientRect ? videoEl.getBoundingClientRect() : null;
    var clickX = ev && typeof ev.clientX === 'number' ? ev.clientX : 0;
    var side = (rect && rect.width > 0 && clickX < rect.left + rect.width / 2) ? 'left' : 'right';

    if (now - playerState.lastTapTime < DOUBLE_TAP_MS && playerState.lastTapSide === side) {
      if (playerState.singleTapTimer) {
        window.clearTimeout(playerState.singleTapTimer);
        playerState.singleTapTimer = null;
      }
      playerState.lastTapTime = 0;
      skipBy(side === 'left' ? -SEEK_STEP_SECONDS : SEEK_STEP_SECONDS, true);
      return;
    }

    playerState.lastTapTime = now;
    playerState.lastTapSide = side;
    if (playerState.singleTapTimer) {
      window.clearTimeout(playerState.singleTapTimer);
    }
    playerState.singleTapTimer = window.setTimeout(function () {
      playerState.singleTapTimer = null;
      if (!playerState.controlsVisible) {
        showControls(true);
      } else {
        hideControls();
      }
    }, 220);
  };

  playerView.onmousemove = function () {
    if (playerState.open) {
      showControls(true);
    }
  };

  playerView.ontouchstart = function () {
    if (playerState.open && !playerState.controlsVisible) {
      showControls(true);
    }
  };

  videoEl.addEventListener('play', function () {
    updatePlayPauseLabel();
    hidePlayerMessage();
    scheduleHideControls();
  }, false);

  videoEl.addEventListener('pause', function () {
    updatePlayPauseLabel();
    showControls(false);
  }, false);

  videoEl.addEventListener('ended', function () {
    updatePlayPauseLabel();
    showControls(false);
  }, false);

  videoEl.addEventListener('loadedmetadata', function () {
    applyPlaybackSpeed(playerState.speed);
    syncTimeUi();
  }, false);

  videoEl.addEventListener('timeupdate', syncTimeUi, false);
  videoEl.addEventListener('durationchange', syncTimeUi, false);

  videoEl.addEventListener('waiting', function () {
    if (playerState.open && !playerState.fatalError && !videoEl.paused) {
      showPlayerMessage('Buffering...', false);
    }
  }, false);

  videoEl.addEventListener('playing', function () {
    if (playerState.open && !playerState.fatalError) {
      hidePlayerMessage();
    }
  }, false);

  videoEl.addEventListener('canplay', function () {
    if (playerState.open && !playerState.fatalError) {
      hidePlayerMessage();
    }
  }, false);

  videoEl.addEventListener('error', function () {
    if (!playerState.open || !playerState.video) return;
    if (!videoEl.getAttribute('src')) return;

    var code = videoEl.error ? videoEl.error.code : 0;
    if (code === 1) return;

    if (
      playerState.video.extension === 'mkv' &&
      playerState.playingVariant === 'original' &&
      code !== 2
    ) {
      if (playerState.video.remuxStatus === 'ready' && playerState.video.remuxStreamUrl) {
        startPlaybackSource(playerState.video.remuxStreamUrl, 'mp4');
      } else {
        requestLosslessRemux(playerState.video);
      }
      return;
    }

    playerState.fatalError = true;
    if (code === 2) {
      showPlayerMessage('Network error while playing video. Please try again.', true);
    } else {
      showPlayerMessage('This video format is not supported by your browser.', true);
    }
    showControls(false);
  }, false);

  document.addEventListener('fullscreenchange', updateFullscreenLabel, false);
  document.addEventListener('webkitfullscreenchange', updateFullscreenLabel, false);
  document.addEventListener('mozfullscreenchange', updateFullscreenLabel, false);
  document.addEventListener('MSFullscreenChange', updateFullscreenLabel, false);

  // YouTube TV-style Remote Control Navigation
  document.addEventListener('keydown', function (ev) {
    var code = ev.keyCode || ev.which;

    // Close modals with Escape / TV Back
    if (!hasClass(passwordModal, 'hidden')) {
      if (code === 27 || code === 461 || code === 10009) {
        ev.preventDefault();
        closePasswordModal();
      }
      return;
    }

    if (!hasClass(uploadModal, 'hidden')) {
      if ((code === 27 || code === 461 || code === 10009) && !uploadState.active) {
        ev.preventDefault();
        closeUploadModal();
      }
      return;
    }

    if (!playerState.open) return;

    var target = ev.target || ev.srcElement;
    var btnIdx = indexOfButton(target);
    var onBackBtn = target === backBtn;
    var onSeekBar = target === seekBar;
    var onStage = !onBackBtn && !onSeekBar && btnIdx === -1;

    // Back / Escape / Backspace / LG/Linux TV Back (461) / Samsung Tizen Back (10009)
    if (code === 27 || code === 8 || code === 461 || code === 10009) {
      ev.preventDefault();
      if (isFullscreenActive()) {
        exitFullscreen();
      } else {
        goBackFromPlayer();
      }
      return;
    }

    // Dedicated Media keys always work
    if (code === 179 || code === 415 || code === 19) {
      ev.preventDefault();
      togglePlayPause();
      return;
    }
    if (code === 412) {
      ev.preventDefault();
      skipBy(-SEEK_STEP_SECONDS, true);
      return;
    }
    if (code === 417) {
      ev.preventDefault();
      skipBy(SEEK_STEP_SECONDS, true);
      return;
    }

    // Remote LEFT (37) / RIGHT (39):
    // When on stage (or controls hidden or on Back or seek bar) -> skip -10s / +10s immediately like YouTube TV!
    if (code === 37) {
      if (!playerState.controlsVisible || onStage || onBackBtn || onSeekBar) {
        ev.preventDefault();
        skipBy(-SEEK_STEP_SECONDS, true);
        return;
      }
      // Inside bottom control buttons row: move focus left
      if (btnIdx > 0) {
        ev.preventDefault();
        bottomButtons[btnIdx - 1].focus();
        showControls(true);
      } else if (btnIdx === 0) {
        ev.preventDefault();
        skipBy(-SEEK_STEP_SECONDS, true);
      }
      return;
    }

    if (code === 39) {
      if (!playerState.controlsVisible || onStage || onBackBtn || onSeekBar) {
        ev.preventDefault();
        skipBy(SEEK_STEP_SECONDS, true);
        return;
      }
      // Inside bottom control buttons row: move focus right
      if (btnIdx >= 0 && btnIdx < bottomButtons.length - 1) {
        ev.preventDefault();
        bottomButtons[btnIdx + 1].focus();
        showControls(true);
      } else if (btnIdx === bottomButtons.length - 1) {
        ev.preventDefault();
        skipBy(SEEK_STEP_SECONDS, true);
      }
      return;
    }

    // Remote DOWN (40): move from stage/Back -> Play/Pause button
    if (code === 40) {
      ev.preventDefault();
      showControls(true);
      if (onStage || onBackBtn || onSeekBar) {
        playPauseBtn.focus();
      }
      return;
    }

    // Remote UP (38): bottom buttons -> stage (so Left/Right seek ±10s) -> Back button
    if (code === 38) {
      ev.preventDefault();
      showControls(true);
      if (btnIdx !== -1 || onSeekBar) {
        focusPlayerStage();
      } else if (onStage) {
        backBtn.focus();
      }
      return;
    }

    // OK / Enter (13) or Space (32) when on stage toggles Play/Pause immediately
    if ((code === 13 || code === 32) && (onStage || onSeekBar)) {
      ev.preventDefault();
      togglePlayPause();
      return;
    }

    // 'f' / 'F' toggles fullscreen
    if (code === 70) {
      ev.preventDefault();
      toggleFullscreen();
    }
  }, false);

  // Initial load
  loadVideos();
})();
