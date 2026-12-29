/* Progress photos: guided angles, camera capture, JPEG compression, and on-device IndexedDB storage.
   Blobs live in IndexedDB (not localStorage, which is ~5 MB); Firebase Storage syncs them when signed in. */
(function (root) {
  'use strict';

  const DB_NAME = 'gymtracker-photos';
  const DB_VER = 1;
  const STORE = 'blobs';

  const ANGLES = [
    {
      id: 'front',
      label: 'Front',
      short: 'Front',
      tip: 'Face the camera straight on. Keep chest up, arms slightly out (relaxed or flexed), feet hip-width apart.',
      // Minimal front-facing torso/full-body guide (viewBox 0 0 200 300)
      guide: '<ellipse cx="100" cy="40" rx="20" ry="25"/><path d="M84 62c-16 8-32 16-36 32l-10 68c-1 8 8 10 12 2l12-44v62l-6 96c0 8 14 8 16 0l12-74h32l12 74c2 8 16 8 16 0l-6-96v-62l12 44c4 8 13 6 12-2l-10-68c-4-16-20-24-36-32"/>',
    },
    {
      id: 'side',
      label: 'Side',
      short: 'Side',
      tip: 'Turn 90° sideways. Stand tall with shoulders back, chin level, core neutral, and arm slightly forward or down.',
      // Minimal side-profile guide (viewBox 0 0 200 300)
      guide: '<ellipse cx="102" cy="40" rx="18" ry="24"/><path d="M96 63c-14 10-20 26-20 48 0 18 8 34 6 58l-4 108c0 8 14 9 18 1l10-86c6-12 10-24 12-42 6-14 8-30 4-50-2-18-8-30-16-37"/>',
    },
    {
      id: 'back',
      label: 'Back',
      short: 'Back',
      tip: 'Face away from the camera. Keep shoulders relaxed or slightly spread, head straight, and heels visible in frame.',
      // Minimal back-facing guide (viewBox 0 0 200 300)
      guide: '<ellipse cx="100" cy="40" rx="20" ry="24"/><path d="M82 62c-18 8-34 18-38 36l-8 62c-1 8 8 10 12 2l12-42 2 62-6 96c0 8 14 8 16 0l12-74h32l12 74c2 8 16 8 16 0l-6-96 2-62 12 42c4 8 13 6 12-2l-8-62c-4-18-20-28-38-36"/><path d="M100 68v86" stroke-dasharray="4 6"/>',
    },
  ];

  const angleInfo = (id) => ANGLES.find((a) => a.id === id) || ANGLES[0];

  // ---------- IndexedDB ----------
  let dbPromise = null;
  function openDb() {
    if (!root.indexedDB) return Promise.reject(new Error('IndexedDB unavailable'));
    dbPromise = dbPromise || new Promise((resolve, reject) => {
      const req = root.indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { dbPromise = null; reject(req.error); };
    });
    return dbPromise;
  }

  const blobKey = (profileId, photoId) => `${profileId}:${photoId}`;

  async function putLocal(profileId, photoId, blob) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(blob, blobKey(profileId, photoId));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function getLocal(profileId, photoId) {
    try {
      const db = await openDb();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readonly');
        const req = tx.objectStore(STORE).get(blobKey(profileId, photoId));
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
    } catch (e) {
      return null;
    }
  }

  async function delLocal(profileId, photoId) {
    try {
      const db = await openDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).delete(blobKey(profileId, photoId));
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch (e) { /* already gone */ }
    revokeUrl(blobKey(profileId, photoId));
  }

  async function clearProfile(profileId) {
    try {
      const db = await openDb();
      const prefix = `${profileId}:`;
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        const store = tx.objectStore(STORE);
        const req = store.openCursor();
        req.onsuccess = () => {
          const cur = req.result;
          if (!cur) return;
          if (typeof cur.key === 'string' && cur.key.startsWith(prefix)) {
            cur.delete();
            revokeUrl(cur.key);
          }
          cur.continue();
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch (e) { /* storage unavailable */ }
  }

  // ---------- Object URL cache ----------
  const urls = new Map();
  function cacheUrl(key, blob) {
    if (!blob) return '';
    const old = urls.get(key);
    if (old && old.blob === blob) return old.url;
    if (old) URL.revokeObjectURL(old.url);
    const url = URL.createObjectURL(blob);
    urls.set(key, { blob, url });
    return url;
  }
  function revokeUrl(key) {
    const old = urls.get(key);
    if (old) {
      URL.revokeObjectURL(old.url);
      urls.delete(key);
    }
  }
  const getCachedUrl = (profileId, photoId) => urls.get(blobKey(profileId, photoId))?.url || '';

  // ---------- Compression ----------
  function canvasToJpeg(canvas, quality = 0.78) {
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Couldn\'t save image'))), 'image/jpeg', quality);
    });
  }

  function scaledSize(w, h, maxSide = 1080) {
    const top = Math.max(w, h);
    if (!top || top <= maxSide) return [Math.max(1, Math.round(w)), Math.max(1, Math.round(h))];
    const r = maxSide / top;
    return [Math.max(1, Math.round(w * r)), Math.max(1, Math.round(h * r))];
  }

  // Draws an image file/blob onto a resized canvas and exports a compressed JPEG.
  // Sized to look sharp on phones while staying well below Firestore's 1 MiB document limit.
  async function compressFile(file, maxSide = 900, quality = 0.72) {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Couldn\'t read that image'));
        el.src = url;
      });
      const [w, h] = scaledSize(img.naturalWidth || img.width, img.naturalHeight || img.height, maxSide);
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      canvas.getContext('2d').drawImage(img, 0, 0, w, h);
      return await canvasToJpeg(canvas, quality);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  // ---------- Base64 helpers (for free Firestore Spark photo sync) ----------
  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const res = String(reader.result || '');
        const idx = res.indexOf(',');
        resolve(idx >= 0 ? res.slice(idx + 1) : res);
      };
      reader.onerror = () => reject(reader.error || new Error('Couldn\'t encode image'));
      reader.readAsDataURL(blob);
    });
  }

  function base64ToBlob(b64, type = 'image/jpeg') {
    const raw = b64.includes(',') ? b64.slice(b64.indexOf(',') + 1) : b64;
    const bin = atob(raw);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type });
  }

  // ---------- Live camera ----------
  let stream = null;
  let camRun = 0; // bumped on stopCamera() so a pending open knows it was cancelled

  const cameraSupported = () => !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);

  async function startCamera(video, facing = 'user') {
    stopCamera();
    const mine = camRun;
    const s = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: facing }, width: { ideal: 1280 }, height: { ideal: 1600 } },
      audio: false,
    });
    if (mine !== camRun) {
      s.getTracks().forEach((t) => t.stop());
      return false;
    }
    stream = s;
    video.srcObject = s;
    video.muted = true;
    await video.play();
    return true;
  }

  function stopCamera() {
    camRun++;
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }

  async function captureFrame(video, mirror = false, maxSide = 900, quality = 0.72) {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) throw new Error('Camera isn\'t ready yet.');
    const [w, h] = scaledSize(vw, vh, maxSide);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (mirror) {
      ctx.translate(w, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(video, 0, 0, w, h);
    return canvasToJpeg(canvas, quality);
  }

  root.GymPhotos = {
    ANGLES, angleInfo, blobKey,
    putLocal, getLocal, delLocal, clearProfile,
    cacheUrl, revokeUrl, getCachedUrl,
    compressFile, blobToBase64, base64ToBlob, cameraSupported, startCamera, stopCamera, captureFrame,
  };
})(window);
