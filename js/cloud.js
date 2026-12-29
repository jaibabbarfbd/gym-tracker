/* Email and Google accounts, and cloud backup with Firebase (Auth + Firestore). The SDK is loaded from Google's
   CDN only when someone uses an account, and only if js/firebase-config.js has the project settings.
   Data layout: users/{uid}/chunks/{name} = { json } (see GymLogic.splitChunks) and
   users/{uid}/sync/meta = { rev, hashes: { chunk name: hash }, at }. */
(function (root) {
  'use strict';
  const CDN = 'https://www.gstatic.com/firebasejs/12.19.0';
  const config = root.GYM_FIREBASE || null;
  const configured = !!(config && config.apiKey && config.projectId);
  let loading = null;

  function load() {
    loading = loading || (async () => {
      const [{ initializeApp }, A, F] = await Promise.all([
        import(`${CDN}/firebase-app.js`), import(`${CDN}/firebase-auth.js`), import(`${CDN}/firebase-firestore-lite.js`),
      ]);
      const app = initializeApp(config);
      // No popup/redirect helper here, so email sign-in also works inside the Android app.
      // Google sign-in passes the helper itself (see signInWithGoogle).
      const auth = A.initializeAuth(app, { persistence: [A.indexedDBLocalPersistence, A.browserLocalPersistence] });
      return { app, auth, db: F.getFirestore(app), A, F };
    })();
    loading.catch(() => { loading = null; }); // offline: try again next time
    return loading;
  }

  // Loads the SDK ahead of a Google sign-in tap: browsers only allow the popup straight after
  // the tap, not after the SDK has downloaded.
  function preload() {
    if (configured) load().catch(() => {});
  }

  // The signed-in user on this device, once Firebase has checked (null if none).
  async function currentUser() {
    const { auth } = await load();
    await auth.authStateReady();
    return auth.currentUser;
  }

  async function signUp(email, password) {
    const { auth, A } = await load();
    const { user } = await A.createUserWithEmailAndPassword(auth, email, password);
    A.sendEmailVerification(user).catch(() => {});
    return user;
  }

  async function signIn(email, password) {
    const { auth, A } = await load();
    return (await A.signInWithEmailAndPassword(auth, email, password)).user;
  }

  // Google sign-in in a popup: it creates the account the first time. A popup, not a redirect,
  // because redirects break when the site and the auth domain differ (GitHub Pages) in browsers
  // that partition storage. Google refuses embedded web views, so the Android app can't use it.
  async function signInWithGoogle() {
    const { auth, A } = await load();
    const provider = new A.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    return (await A.signInWithPopup(auth, provider, A.browserPopupRedirectResolver)).user;
  }

  async function signOut() {
    const { auth, A } = await load();
    await A.signOut(auth);
  }

  async function resetPassword(email) {
    const { auth, A } = await load();
    await A.sendPasswordResetEmail(auth, email);
  }

  const metaRef = ({ F, db }, uid) => F.doc(db, 'users', uid, 'sync', 'meta');
  const chunkRef = ({ F, db }, uid, name) => F.doc(db, 'users', uid, 'chunks', name);

  async function getMeta(uid) {
    const fb = await load();
    const snap = await fb.F.getDoc(metaRef(fb, uid));
    return snap.exists() ? snap.data() : { rev: 0, hashes: {} };
  }

  // { name: chunk } for the given chunk names.
  async function getChunks(uid, names) {
    const fb = await load();
    const snaps = await Promise.all(names.map((n) => fb.F.getDoc(chunkRef(fb, uid, n))));
    return Object.fromEntries(names.map((n, i) => [n, snaps[i].exists() ? JSON.parse(snaps[i].data().json) : {}]));
  }

  // Writes the chunks if the account is still at revision `rev`. False if another phone synced first.
  // Chunks are stored as JSON text, which sidesteps Firestore's limits on field names and nested arrays.
  async function commit(uid, rev, chunks, hashes) {
    const fb = await load();
    return fb.F.runTransaction(fb.db, async (tx) => {
      const ref = metaRef(fb, uid);
      const snap = await tx.get(ref);
      const meta = snap.exists() ? snap.data() : { rev: 0, hashes: {} };
      if ((meta.rev || 0) !== rev) return false;
      for (const [name, data] of Object.entries(chunks)) tx.set(chunkRef(fb, uid, name), { json: JSON.stringify(data) });
      tx.set(ref, { rev: rev + 1, hashes: { ...meta.hashes, ...hashes }, at: Date.now() });
      return true;
    });
  }

  // Deletes everything stored for the account, then the account. Asks for the password again
  // first, or for Google accounts (no password given) for Google sign-in again.
  async function deleteAccount(password) {
    const fb = await load();
    const user = fb.auth.currentUser;
    if (password) await fb.A.reauthenticateWithCredential(user, fb.A.EmailAuthProvider.credential(user.email, password));
    else await fb.A.reauthenticateWithPopup(user, new fb.A.GoogleAuthProvider(), fb.A.browserPopupRedirectResolver);
    const meta = await getMeta(user.uid);
    const batch = fb.F.writeBatch(fb.db);
    for (const name of Object.keys(meta.hashes || {})) batch.delete(chunkRef(fb, user.uid, name));
    batch.delete(metaRef(fb, user.uid));
    await batch.commit();
    await fb.A.deleteUser(user);
  }

  // ---------- Firebase Storage (progress photos, loaded on demand) ----------
  let storageLoading = null;
  function loadStorage() {
    storageLoading = storageLoading || (async () => {
      const [fb, S] = await Promise.all([load(), import(`${CDN}/firebase-storage.js`)]);
      return { storage: S.getStorage(fb.app), S };
    })();
    storageLoading.catch(() => { storageLoading = null; });
    return storageLoading;
  }

  const photoRef = ({ storage, S }, uid, path) => S.ref(storage, `users/${uid}/photos/${path}`);

  async function uploadPhoto(uid, path, blob) {
    const st = await loadStorage();
    await st.S.uploadBytes(photoRef(st, uid, path), blob, { contentType: 'image/jpeg', cacheControl: 'private, max-age=31536000' });
  }

  async function downloadPhoto(uid, path) {
    const st = await loadStorage();
    return st.S.getBlob(photoRef(st, uid, path));
  }

  async function deletePhoto(uid, path) {
    const st = await loadStorage();
    try {
      await st.S.deleteObject(photoRef(st, uid, path));
    } catch (e) {
      if (e?.code !== 'storage/object-not-found') throw e;
    }
  }

  const MESSAGES = {
    'auth/invalid-email': 'That email address doesn\'t look right.',
    'auth/missing-email': 'Enter your email address.',
    'auth/email-already-in-use': 'There\'s already an account with this email. Sign in instead, or use Continue with Google if you made it that way.',
    'auth/account-exists-with-different-credential': 'This email already has an account. Sign in with your email and password.',
    'auth/popup-blocked': 'The Google sign-in window was blocked. Allow pop-ups for this site and try again.',
    'auth/operation-not-allowed': 'Google sign-in isn\'t switched on for this app yet.',
    'auth/unauthorized-domain': 'Google sign-in isn\'t allowed on this web address yet.',
    'auth/user-mismatch': 'That\'s a different Google account. Pick the one you signed in with.',
    'auth/weak-password': 'Use a password with at least 6 characters.',
    'auth/missing-password': 'Enter your password.',
    'auth/invalid-credential': 'Wrong email or password.',
    'auth/wrong-password': 'Wrong email or password.',
    'auth/user-not-found': 'No account with this email. Create one instead.',
    'auth/too-many-requests': 'Too many tries. Wait a few minutes, then try again.',
    'auth/network-request-failed': 'No internet connection.',
    'auth/user-disabled': 'This account has been turned off.',
    'auth/requires-recent-login': 'Please sign in again first.',
    'permission-denied': 'Your account isn\'t allowed to save here. Sign out and back in.',
    'unavailable': 'No internet connection.',
    'storage/unauthorized': 'Photo cloud storage isn\'t allowed yet. Check Storage rules in Firebase.',
    'storage/unauthenticated': 'Please sign in again to sync photos.',
    'storage/quota-exceeded': 'Firebase photo storage limit reached.',
    'storage/retry-limit-exceeded': 'Photo sync timed out. Try again on Wi-Fi.',
    'storage/canceled': 'Photo upload cancelled.',
  };
  // The person closed the Google window themselves: nothing to report.
  const cancelled = (e) => ['auth/popup-closed-by-user', 'auth/cancelled-popup-request'].includes(e?.code);
  function errorText(e) {
    if (MESSAGES[e?.code]) return MESSAGES[e.code];
    if (!navigator.onLine || /Failed to fetch|import|dynamically imported/i.test(e?.message || '')) return 'No internet connection.';
    return `Something went wrong${e?.code ? ` (${e.code})` : ''}. Try again.`;
  }

  root.GymCloud = {
    configured, preload, currentUser, signUp, signIn, signInWithGoogle, signOut, resetPassword,
    getMeta, getChunks, commit, deleteAccount,
    uploadPhoto, downloadPhoto, deletePhoto,
    errorText, cancelled,
  };
})(window);
