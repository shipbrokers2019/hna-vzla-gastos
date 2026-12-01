import { initializeApp } from "https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js";
import {
    getAuth,
    GoogleAuthProvider,
    signInWithPopup,
    signInWithRedirect,
    getRedirectResult,
    signOut,
    onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js";
import {
    initializeFirestore,
    persistentLocalCache,
    persistentMultipleTabManager,
    collection,
    doc,
    getDoc,
    getDocs,
    setDoc,
    deleteDoc,
    onSnapshot,
    writeBatch
} from "https://www.gstatic.com/firebasejs/11.6.0/firebase-firestore.js";

const FIREBASE_CONFIG = {
    projectId: "hna-vzla-gastos",
    appId: "1:242729908299:web:bbd9a727e05df9baf8f5ce",
    storageBucket: "hna-vzla-gastos.firebasestorage.app",
    apiKey: "AIzaSyC8WdSWKtnha_5OC0C0KZfzCH7FMpZwchg",
    authDomain: "hna-vzla-gastos.firebaseapp.com",
    messagingSenderId: "242729908299"
};

const OWNER_EMAIL = "shipbrokers2019@gmail.com";
const CHUNK_SIZE = 500000;
const INLINE_PHOTO_LIMIT = 450000;

const firebaseApp = initializeApp(FIREBASE_CONFIG);
const auth = getAuth(firebaseApp);
const fsDb = initializeFirestore(firebaseApp, {
    localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() })
});
const provider = new GoogleAuthProvider();
provider.setCustomParameters({ prompt: "select_account" });

let currentUser = null;
let isAuthorizedUser = false;
let unsubscribers = [];
let callbacks = null;
let initialSyncDone = false;
let cachedAllowedEmails = [];

function normalizeEmail(email) {
    return String(email || "").trim().toLowerCase();
}

function isOwner(user = currentUser) {
    return Boolean(user && user.emailVerified && normalizeEmail(user.email) === OWNER_EMAIL);
}

function notifyAuthState(status, message = "") {
    if (callbacks && typeof callbacks.onAuthUpdate === "function") {
        callbacks.onAuthUpdate({
            user: currentUser,
            authorized: isAuthorizedUser,
            isOwner: isOwner(currentUser),
            status,
            message,
            allowedEmails: [...cachedAllowedEmails]
        });
    }
}

function clearSubscriptions() {
    unsubscribers.forEach((unsub) => {
        try { unsub(); } catch { /* ignore */ }
    });
    unsubscribers = [];
    initialSyncDone = false;
}

// --- Chunked file storage in /archivos/{fileId}/chunks/{i} ---
async function uploadChunkedFile(fileId, meta, dataUrl) {
    if (!dataUrl || !isAuthorizedUser) return;
    const totalChunks = Math.max(1, Math.ceil(dataUrl.length / CHUNK_SIZE));
    const batch = writeBatch(fsDb);

    batch.set(doc(fsDb, "archivos", fileId), {
        id: fileId,
        name: meta.name || "documento",
        type: meta.type || "application/octet-stream",
        sizeKb: Number(meta.sizeKb) || Math.max(1, Math.round((dataUrl.length * 3) / 4 / 1024)),
        chunkCount: totalChunks,
        updatedAt: new Date().toISOString(),
        updatedBy: normalizeEmail(currentUser?.email)
    });

    for (let i = 0; i < totalChunks; i++) {
        const slice = dataUrl.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
        batch.set(doc(fsDb, "archivos", fileId, "chunks", String(i)), {
            index: i,
            data: slice
        });
    }
    await batch.commit();
}

async function downloadChunkedFile(fileId) {
    if (!fileId || !isAuthorizedUser) return null;
    try {
        const chunksSnap = await getDocs(collection(fsDb, "archivos", fileId, "chunks"));
        if (chunksSnap.empty) return null;
        const parts = [];
        chunksSnap.forEach((d) => {
            const data = d.data();
            parts.push({ index: Number(data.index) || 0, data: String(data.data || "") });
        });
        parts.sort((a, b) => a.index - b.index);
        return parts.map((p) => p.data).join("");
    } catch (err) {
        console.warn("Error descargando archivo adjunto:", fileId, err);
        return null;
    }
}

async function deleteChunkedFile(fileId) {
    if (!fileId || !isAuthorizedUser) return;
    try {
        const chunksSnap = await getDocs(collection(fsDb, "archivos", fileId, "chunks"));
        const batch = writeBatch(fsDb);
        chunksSnap.forEach((d) => batch.delete(d.ref));
        batch.delete(doc(fsDb, "archivos", fileId));
        await batch.commit();
    } catch (err) {
        console.warn("Error borrando archivo adjunto:", fileId, err);
    }
}

// --- Serialization helpers ---
async function pushMovimiento(mov) {
    if (!isAuthorizedUser || !mov || !mov.id) return;
    const payload = {
        id: String(mov.id),
        fecha: String(mov.fecha || ""),
        tipo: String(mov.tipo || "GASTO_OPEX"),
        codigoCc: String(mov.codigoCc || "INST-VZLA"),
        categoria: String(mov.categoria || "PROY_OP"),
        moneda: mov.moneda === "VES" ? "VES" : "USD",
        monto: Number(mov.monto) || 0,
        tasa: Number(mov.tasa) > 0 ? Number(mov.tasa) : 1,
        montoUsd: Number(mov.montoUsd) || 0,
        contraparte: String(mov.contraparte || ""),
        estadoSoporte: String(mov.estadoSoporte || "CON_SOPORTE"),
        metodoPago: String(mov.metodoPago || "EFECTIVO_USD"),
        referencia: String(mov.referencia || ""),
        nota: String(mov.nota || ""),
        fotoSoporte: null,
        soporteNombre: mov.soporteNombre || null,
        soporteTipo: mov.soporteTipo || null,
        soporteSizeKb: Number(mov.soporteSizeKb) || 0,
        soporteFileId: null,
        updatedAt: new Date().toISOString(),
        updatedBy: normalizeEmail(currentUser?.email)
    };

    if (mov.fotoSoporte) {
        if (mov.fotoSoporte.length <= INLINE_PHOTO_LIMIT) {
            payload.fotoSoporte = mov.fotoSoporte;
        } else {
            const fileId = `mov-${mov.id}`;
            await uploadChunkedFile(
                fileId,
                {
                    name: mov.soporteNombre || `${mov.id}-soporte`,
                    type: mov.soporteTipo || "application/octet-stream",
                    sizeKb: mov.soporteSizeKb || 0
                },
                mov.fotoSoporte
            );
            payload.soporteFileId = fileId;
        }
    }

    await setDoc(doc(fsDb, "movimientos", payload.id), payload);
}

async function removeMovimiento(id) {
    if (!isAuthorizedUser || !id) return;
    await deleteDoc(doc(fsDb, "movimientos", String(id)));
    await deleteChunkedFile(`mov-${id}`);
}

async function pushHito(hito) {
    if (!isAuthorizedUser || !hito || !hito.id) return;
    const rawAdjuntos = Array.isArray(hito.adjuntos) ? hito.adjuntos : [];
    const metaAdjuntos = [];

    for (const docItem of rawAdjuntos) {
        if (!docItem || !docItem.id) continue;
        const fileId = docItem.fileId || `hito-${docItem.id}`;
        if (docItem.dataUrl) {
            await uploadChunkedFile(
                fileId,
                {
                    name: docItem.name || "documento",
                    type: docItem.type || "application/octet-stream",
                    sizeKb: docItem.sizeKb || 0
                },
                docItem.dataUrl
            );
        }
        metaAdjuntos.push({
            id: String(docItem.id),
            name: String(docItem.name || "documento"),
            type: String(docItem.type || "application/octet-stream"),
            sizeKb: Number(docItem.sizeKb) || 0,
            fileId
        });
    }

    const payload = {
        id: String(hito.id),
        fecha: String(hito.fecha || ""),
        frente: String(hito.frente || "SISTEMAS_CONTROL"),
        estado: String(hito.estado || "EN_CURSO"),
        paso: String(hito.paso || ""),
        nota: String(hito.nota || ""),
        adjuntos: metaAdjuntos,
        isChecklistBase: Boolean(hito.isChecklistBase),
        updatedAt: new Date().toISOString(),
        updatedBy: normalizeEmail(currentUser?.email)
    };

    await setDoc(doc(fsDb, "hitos", payload.id), payload);
}

async function removeHito(id, existingHito = null) {
    if (!isAuthorizedUser || !id) return;
    await deleteDoc(doc(fsDb, "hitos", String(id)));
    const adj = Array.isArray(existingHito?.adjuntos) ? existingHito.adjuntos : [];
    for (const d of adj) {
        const fid = d.fileId || (d.id ? `hito-${d.id}` : null);
        if (fid) await deleteChunkedFile(fid);
    }
}

async function pushSettings(settings) {
    if (!isAuthorizedUser || !settings) return;
    const umbral = Number(settings.umbral);
    const tasa = Number(settings.tasa);
    await setDoc(doc(fsDb, "config", "settings"), {
        umbral: Number.isFinite(umbral) && umbral >= 0 ? umbral : 500,
        tasa: Number.isFinite(tasa) && tasa > 0 ? tasa : 45,
        updatedAt: new Date().toISOString(),
        updatedBy: normalizeEmail(currentUser?.email)
    });
}

async function replaceAllInCloud(movList, hitoList, settings) {
    if (!isAuthorizedUser) return;
    // Delete remote docs not in new lists
    const [remMovs, remHitos] = await Promise.all([
        getDocs(collection(fsDb, "movimientos")),
        getDocs(collection(fsDb, "hitos"))
    ]);
    const newMovIds = new Set(movList.map((m) => String(m.id)));
    const newHitoIds = new Set(hitoList.map((h) => String(h.id)));

    for (const d of remMovs.docs) {
        if (!newMovIds.has(d.id)) {
            await deleteDoc(d.ref);
        }
    }
    for (const d of remHitos.docs) {
        if (!newHitoIds.has(d.id)) {
            await deleteDoc(d.ref);
        }
    }

    for (const m of movList) {
        await pushMovimiento(m);
    }
    for (const h of hitoList) {
        await pushHito(h);
    }
    if (settings) {
        await pushSettings(settings);
    }
}

// --- Hydrate remote docs with cached or downloaded binary files ---
async function hydrateMovimientos(remoteDocs) {
    const localMap = new Map((callbacks?.getLocalMovimientos?.() || []).map((m) => [m.id, m]));
    const result = [];
    for (const m of remoteDocs) {
        const item = { ...m };
        if (!item.fotoSoporte && item.soporteFileId) {
            const cached = localMap.get(item.id);
            if (cached && cached.fotoSoporte) {
                item.fotoSoporte = cached.fotoSoporte;
            } else {
                const downloaded = await downloadChunkedFile(item.soporteFileId);
                if (downloaded) item.fotoSoporte = downloaded;
            }
        }
        result.push(item);
    }
    return result;
}

async function hydrateHitos(remoteDocs) {
    const localHitos = callbacks?.getLocalHitos?.() || [];
    const localDocDataById = new Map();
    for (const lh of localHitos) {
        for (const a of (lh.adjuntos || [])) {
            if (a && a.id && a.dataUrl) {
                localDocDataById.set(a.id, a.dataUrl);
            }
        }
    }

    const result = [];
    for (const h of remoteDocs) {
        const adjList = [];
        for (const a of (Array.isArray(h.adjuntos) ? h.adjuntos : [])) {
            const docObj = { ...a };
            if (!docObj.dataUrl) {
                const cachedData = localDocDataById.get(docObj.id);
                if (cachedData) {
                    docObj.dataUrl = cachedData;
                } else if (docObj.fileId) {
                    const downloaded = await downloadChunkedFile(docObj.fileId);
                    if (downloaded) docObj.dataUrl = downloaded;
                }
            }
            adjList.push(docObj);
        }
        result.push({ ...h, adjuntos: adjList });
    }
    return result;
}

// --- Access Management (Owner only) ---
async function updateAllowedEmails(emailList) {
    if (!isOwner(currentUser)) {
        throw new Error("Solo el administrador puede modificar los correos autorizados.");
    }
    const clean = [...new Set(
        emailList
            .map(normalizeEmail)
            .filter((e) => e && e.includes("@") && e !== OWNER_EMAIL)
    )].slice(0, 10);

    await setDoc(doc(fsDb, "config", "access"), {
        allowedEmails: clean,
        updatedAt: new Date().toISOString()
    });
    cachedAllowedEmails = clean;
    notifyAuthState("synced", "Lista de socios actualizada");
    return clean;
}

// --- Verify authorization & start live sync ---
async function startSyncForUser(user) {
    clearSubscriptions();
    currentUser = user;

    if (!user) {
        isAuthorizedUser = false;
        cachedAllowedEmails = [];
        notifyAuthState("signed_out");
        return;
    }

    notifyAuthState("connecting", "Verificando acceso...");

    try {
        const accessSnap = await getDoc(doc(fsDb, "config", "access"));
        cachedAllowedEmails = accessSnap.exists() && Array.isArray(accessSnap.data().allowedEmails)
            ? accessSnap.data().allowedEmails.map(normalizeEmail)
            : [];
        isAuthorizedUser = true;
    } catch (err) {
        if (err && err.code === "permission-denied") {
            isAuthorizedUser = false;
            notifyAuthState(
                "unauthorized",
                `El correo ${user.email} no está autorizado. Pide al administrador (${OWNER_EMAIL}) que lo agregue.`
            );
            return;
        }
        // If offline or doc doesn't exist yet for owner, check owner fallback
        if (isOwner(user)) {
            isAuthorizedUser = true;
            cachedAllowedEmails = [];
        } else {
            isAuthorizedUser = false;
            notifyAuthState("error", "No se pudo verificar acceso en la nube.");
            return;
        }
    }

    // Ensure /config/access exists if owner
    if (isOwner(user)) {
        try {
            const accessSnap = await getDoc(doc(fsDb, "config", "access"));
            if (!accessSnap.exists()) {
                await setDoc(doc(fsDb, "config", "access"), {
                    allowedEmails: [],
                    updatedAt: new Date().toISOString()
                });
            }
        } catch { /* ignore if offline */ }
    }

    // Initial check: if cloud is completely empty and local has data, upload local data once
    try {
        const [movSnap, hitoSnap] = await Promise.all([
            getDocs(collection(fsDb, "movimientos")),
            getDocs(collection(fsDb, "hitos"))
        ]);
        const localMovs = callbacks?.getLocalMovimientos?.() || [];
        const localHitos = callbacks?.getLocalHitos?.() || [];
        if (movSnap.empty && hitoSnap.empty && (localMovs.length > 0 || localHitos.length > 0)) {
            notifyAuthState("syncing", "Subiendo datos locales a la nube...");
            for (const m of localMovs) await pushMovimiento(m);
            for (const h of localHitos) await pushHito(h);
            const localSettings = callbacks?.getLocalSettings?.();
            if (localSettings) await pushSettings(localSettings);
        }
    } catch (err) {
        console.warn("Initial cloud seed check skipped:", err);
    }

    initialSyncDone = true;
    notifyAuthState("synced", "Sincronizado en tiempo real");

    // Live listeners
    const unsubMovs = onSnapshot(
        collection(fsDb, "movimientos"),
        async (snap) => {
            const list = [];
            snap.forEach((d) => list.push(d.data()));
            const hydrated = await hydrateMovimientos(list);
            if (callbacks?.onRemoteMovimientos) {
                await callbacks.onRemoteMovimientos(hydrated);
            }
        },
        (err) => console.warn("Movimientos snapshot error:", err)
    );

    const unsubHitos = onSnapshot(
        collection(fsDb, "hitos"),
        async (snap) => {
            const list = [];
            snap.forEach((d) => list.push(d.data()));
            const hydrated = await hydrateHitos(list);
            if (callbacks?.onRemoteHitos) {
                await callbacks.onRemoteHitos(hydrated);
            }
        },
        (err) => console.warn("Hitos snapshot error:", err)
    );

    const unsubSettings = onSnapshot(
        doc(fsDb, "config", "settings"),
        (snap) => {
            if (snap.exists() && callbacks?.onRemoteSettings) {
                callbacks.onRemoteSettings(snap.data());
            }
        },
        (err) => console.warn("Settings snapshot error:", err)
    );

    const unsubAccess = onSnapshot(
        doc(fsDb, "config", "access"),
        (snap) => {
            cachedAllowedEmails = snap.exists() && Array.isArray(snap.data().allowedEmails)
                ? snap.data().allowedEmails.map(normalizeEmail)
                : [];
            notifyAuthState("synced");
        },
        () => {}
    );

    unsubscribers.push(unsubMovs, unsubHitos, unsubSettings, unsubAccess);
}

async function signInGoogle() {
    try {
        await signInWithPopup(auth, provider);
    } catch (err) {
        if (err && (err.code === "auth/popup-blocked" || err.code === "auth/operation-not-supported-in-this-environment")) {
            await signInWithRedirect(auth, provider);
            return;
        }
        if (err && err.code === "auth/unauthorized-domain") {
            throw new Error(
                `El dominio "${window.location.hostname}" aún no está autorizado en Firebase Authentication. Agrégalo en Authorized Domains.`
            );
        }
        throw err;
    }
}

async function signOutGoogle() {
    clearSubscriptions();
    isAuthorizedUser = false;
    await signOut(auth);
}

function initCloudSync(cbs) {
    callbacks = cbs;
    getRedirectResult(auth).catch((err) => {
        console.warn("Redirect login error:", err);
    });
    onAuthStateChanged(auth, (user) => {
        startSyncForUser(user);
    });
}

window.HnaCloud = {
    init: initCloudSync,
    signIn: signInGoogle,
    signOut: signOutGoogle,
    pushMovimiento,
    removeMovimiento,
    pushHito,
    removeHito,
    pushSettings,
    replaceAllInCloud,
    updateAllowedEmails,
    isReady: () => Boolean(isAuthorizedUser && initialSyncDone),
    isOwner: () => isOwner(currentUser),
    getAllowedEmails: () => [...cachedAllowedEmails],
    getUser: () => currentUser
};

window.dispatchEvent(new Event("hna-cloud-ready"));

