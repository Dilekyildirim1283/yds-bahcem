import { firebaseConfig } from './firebase-config.js?v=spark';

const ui = window.bahcem;
const login = document.getElementById('googleSignIn');
const logout = document.getElementById('googleSignOut');
const account = document.getElementById('cloudAccount');
const status = document.getElementById('cloudStatus');
const empty = () => ({ days: {}, exams: [] });
const copy = value => JSON.parse(JSON.stringify(value));
const dayId = /^(?:[0-9]|[12][0-9])-[0-5]$/;
const examId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const dayText = ['minutes', 'words', 'note', 'vocabulary'];
let current;
let reconcileTimer;

function limit(value, size) {
  return String(value ?? '').slice(0, size);
}

function normalize(value) {
  if (!value?.days || typeof value.days !== 'object' || Array.isArray(value.days) || !Array.isArray(value.exams)) {
    throw new Error('Geçersiz yedek');
  }
  const days = {};
  for (const [id, row] of Object.entries(value.days)) {
    if (!dayId.test(id) || !Array.isArray(row?.checks) || row.checks.length !== 4 || row.checks.some(v => typeof v !== 'boolean')) {
      throw new Error('Yedekte geçersiz çalışma günü var');
    }
    days[id] = {
      checks: row.checks.slice(),
      minutes: limit(row.minutes, 16), words: limit(row.words, 16),
      note: limit(row.note, 16000), vocabulary: limit(row.vocabulary, 16000),
    };
  }
  const seen = new Set();
  const exams = value.exams.map(row => {
    if (!row || !Number.isInteger(row.correct) || !Number.isInteger(row.wrong) || row.correct < 0 || row.wrong < 0 || row.correct + row.wrong > 80) {
      throw new Error('Yedekte geçersiz deneme var');
    }
    const id = examId.test(row.id ?? '') && !seen.has(row.id) ? row.id : crypto.randomUUID();
    seen.add(id);
    return {
      id, name: limit(row.name, 240), date: limit(row.date, 16), correct: row.correct, wrong: row.wrong,
      mode: limit(row.mode, 80), note: limit(row.note, 16000),
    };
  });
  return { days, exams };
}

function daysToDocs(days) {
  return Object.fromEntries(Object.entries(days).map(([id, row]) => {
    const { checks, ...fields } = row;
    checks.forEach((checked, index) => { fields[`task${index}`] = checked; });
    return [id, fields];
  }));
}

function examsToDocs(exams) {
  return Object.fromEntries(exams.map(({ id, ...fields }) => [id, fields]));
}

function captureChanges(queue, before, after, replace) {
  for (const id of Object.keys(before)) {
    if (!Object.hasOwn(after, id)) queue[id] = null;
  }
  for (const [id, fields] of Object.entries(after)) {
    const changes = Object.fromEntries(Object.entries(fields).filter(([key, val]) => before[id]?.[key] !== val));
    if (Object.keys(changes).length) queue[id] = { ...queue[id], ...(replace ? fields : changes) };
  }
}

function mergeDocs(remote, pending) {
  const result = { ...remote };
  for (const [id, patch] of Object.entries(pending)) {
    if (patch === null) delete result[id];
    else result[id] = { ...result[id], ...patch };
  }
  return result;
}

function readCache(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key));
    return { view: normalize(value.view), pending: value.pending };
  } catch {
    return { view: empty(), pending: { days: {}, exams: {} } };
  }
}

function setStatus(session) {
  if (current !== session) return;
  const pending = ['days', 'exams'].some(group => Object.keys(session.pending[group]).length);
  if (session.error) status.textContent = 'Bulut bağlantısı kurulamadı. Cihazda bekleyen kayıtları görmek veya yedeklemek için bu hesapta kalın.';
  else if (pending) status.textContent = 'Değişiklikler eşitlenmeyi bekliyor…';
  else if (session.server.size === 2) status.textContent = '✓ Kayıtlar Google hesabınızla eşitlendi.';
  else status.textContent = 'Buluta bağlanılıyor. Bu cihazdaki kayıtlar gösteriliyor.';
}

function persist(session) {
  localStorage.setItem(session.key, JSON.stringify({ view: session.view, pending: session.pending }));
}

function persistQuietly(session) {
  try { persist(session); } catch {
    document.getElementById('storageStatus').textContent = 'Cihazda yedek saklanamıyor. Önemli kayıtların JSON yedeğini indirin.';
  }
}

function reconcile(session) {
  if (session.initial.size < 2) return;
  const days = mergeDocs(session.remote.days, session.pending.days);
  const exams = mergeDocs(session.remote.exams, session.pending.exams);
  const updated = normalize({
    days: Object.fromEntries(Object.entries(days).map(([id, row]) => [id, {
      ...row, checks: [0, 1, 2, 3].map(i => row[`task${i}`] === true),
    }])),
    exams: Object.entries(exams).map(([id, row]) => ({ ...row, id })),
  });
  updated.exams.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  if (JSON.stringify(updated) !== JSON.stringify(session.view)) {
    session.view = copy(updated);
    ui.display(updated);
    persistQuietly(session);
  }
}

function listen(session, group) {
  return session.dbApi.onSnapshot(session.refs[group], { includeMetadataChanges: true }, snapshot => {
    if (current !== session || (snapshot.metadata.fromCache && !session.initial.has(group))) return;
    session.initial.add(group);
    if (snapshot.metadata.fromCache) session.server.delete(group);
    else session.server.add(group);
    session.remote[group] = Object.fromEntries(snapshot.docs.map(doc => [doc.id, doc.data()]));
    reconcile(session);
    setStatus(session);
  }, () => {
    session.error = true;
    setStatus(session);
  });
}

function flush(session) {
  if (!session || current !== session) return;
  const { doc, setDoc, deleteDoc } = session.dbApi;
  for (const group of ['days', 'exams']) {
    for (const [id, change] of Object.entries(session.pending[group])) {
      const operation = `${group}/${id}`;
      if (session.inFlight.has(operation)) continue;
      session.inFlight.add(operation);
      const ref = doc(session.refs[group], id);
      const writing = change === null ? deleteDoc(ref) : setDoc(ref, change, { merge: true });
      writing.then(() => {
        session.inFlight.delete(operation);
        if (session.pending[group][id] === change) delete session.pending[group][id];
        if (current !== session) return;
        session.error = false;
        persistQuietly(session);
        setStatus(session);
        flush(session);
      }, () => {
        session.inFlight.delete(operation);
        session.error = true;
        setStatus(session);
      });
    }
  }
}

ui.install({
  get active() { return Boolean(current); },
  get canReplace() { return !current || (current.server.size === 2 && navigator.onLine); },
  normalize,
  save(value) {
    if (!current) return;
    const session = current;
    const next = normalize(value);
    captureChanges(session.pending.days, daysToDocs(session.view.days), daysToDocs(next.days), false);
    captureChanges(session.pending.exams, examsToDocs(session.view.exams), examsToDocs(next.exams), true);
    session.view = next;
    clearTimeout(reconcileTimer);
    reconcileTimer = setTimeout(() => flush(session), 450);
    setStatus(session);
    persist(session);
  },
});

window.addEventListener('online', () => flush(current));
document.addEventListener('visibilitychange', () => { if (document.hidden) flush(current); });

async function connect() {
  if (!firebaseConfig.projectId) {
    status.textContent = 'Bulut yapılandırması bekleniyor. Kayıtlar bu cihazda saklanır.';
    return;
  }
  const [appApi, authApi, dbApi] = await Promise.all([
    import('https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js'),
    import('https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js'),
    import('https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js'),
  ]);
  const app = appApi.initializeApp(firebaseConfig);
  const auth = authApi.getAuth(app);
  auth.languageCode = 'tr';
  const database = dbApi.getFirestore(app);
  const provider = new authApi.GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  login.onclick = async () => {
    try { await authApi.signInWithPopup(auth, provider); }
    catch (error) {
      const messages = {
        'auth/popup-blocked': 'Tarayıcı giriş penceresini engelledi. Bu site için açılır pencerelere izin verip yeniden deneyin.',
        'auth/unauthorized-domain': 'Bu web adresi Google girişi için henüz yetkilendirilmemiş.',
        'auth/operation-not-allowed': 'Google girişi Firebase’de henüz etkinleştirilmemiş.',
      };
      status.textContent = messages[error.code] ?? 'Google girişi tamamlanamadı. Yeniden deneyin.';
    }
  };
  logout.onclick = async () => {
    flush(current);
    try { await authApi.signOut(auth); }
    catch { status.textContent = 'Oturum kapatılamadı. Yeniden deneyin.'; }
  };
  authApi.onAuthStateChanged(auth, user => {
    clearTimeout(reconcileTimer);
    current?.unsubscribe.forEach(stop => stop());
    current = undefined;
    login.disabled = false;
    login.classList.toggle('hidden', Boolean(user));
    logout.classList.toggle('hidden', !user);
    account.classList.toggle('hidden', !user);
    account.textContent = user?.email ?? '';
    if (!user) {
      ui.display(ui.getGuest());
      status.textContent = 'Bu cihazdaki misafir kayıtları gösteriliyor.';
      return;
    }
    const key = `yds-bahcem-cloud-v1:${user.uid}`;
    const session = current = {
      key, dbApi, ...readCache(key), inFlight: new Set(), initial: new Set(), server: new Set(),
      remote: { days: {}, exams: {} },
      refs: {
        days: dbApi.collection(database, 'users', user.uid, 'days'),
        exams: dbApi.collection(database, 'users', user.uid, 'exams'),
      },
    };
    ui.display(copy(session.view));
    session.unsubscribe = ['days', 'exams'].map(group => listen(session, group));
    setStatus(session);
    flush(session);
  });
}

connect().catch(() => { status.textContent = 'Bulut bağlantısı başlatılamadı. Kayıtlar bu cihazda saklanır.'; });
