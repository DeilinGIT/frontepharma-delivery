// =============================================================
// FRONTEPHARMA DELIVERY - Almacenamiento offline (IndexedDB)
// Usado exclusivamente por el rol "mensajero" para:
// 1. Guardar la última copia de sus entregas pendientes.
// 2. Guardar la cola local de acciones "Entregado" hechas sin conexión.
// 3. Guardar metadatos de sincronización y sesión offline del mensajero.
// =============================================================

(() => {
  "use strict";

  const DB_NAME = "frontepharma_offline_db";
  const DB_VERSION = 3;

  const STORES = {
    DELIVERIES: "deliveries",
    QUEUE: "delivery_queue",
    LOCATIONS: "location_queue",
    CASH: "cash_collected",
    META: "meta"
  };

  let dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;

    dbPromise = new Promise((resolve, reject) => {
      if (!("indexedDB" in window)) {
        reject(new Error("IndexedDB no disponible en este navegador."));
        return;
      }

      const req = indexedDB.open(DB_NAME, DB_VERSION);

      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORES.DELIVERIES)) {
          db.createObjectStore(STORES.DELIVERIES, { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains(STORES.QUEUE)) {
          db.createObjectStore(STORES.QUEUE, { keyPath: "cliente_id" });
        }
        if (!db.objectStoreNames.contains(STORES.LOCATIONS)) {
          db.createObjectStore(STORES.LOCATIONS, { keyPath: "cliente_id" });
        }
        if (!db.objectStoreNames.contains(STORES.CASH)) {
          db.createObjectStore(STORES.CASH, { keyPath: "entrega_id" });
        }
        if (!db.objectStoreNames.contains(STORES.META)) {
          db.createObjectStore(STORES.META, { keyPath: "key" });
        }
      };

      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("No se pudo abrir IndexedDB."));
    });

    return dbPromise;
  }

  function runTx(storeName, mode, operation) {
    return openDb().then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, mode);
          const store = tx.objectStore(storeName);
          let result;
          try {
            result = operation(store, tx);
          } catch (err) {
            reject(err);
            return;
          }

          let reqValue;
          if (result && typeof result.onsuccess !== "undefined") {
            result.onsuccess = () => {
              reqValue = result.result;
            };
          } else {
            reqValue = result;
          }

          tx.oncomplete = () => resolve(reqValue);
          tx.onerror = () => reject(tx.error || new Error("Error en transacción IndexedDB."));
          tx.onabort = () => reject(tx.error || new Error("Transacción IndexedDB abortada."));
        })
    );
  }

  // ---- Entregas cacheadas del mensajero ----

  async function saveCourierDeliveries(courierName, items) {
    const normalized = (items || []).map((item) => ({
      ...item,
      _courier: courierName,
      _saved_at: new Date().toISOString()
    }));

    await runTx(STORES.DELIVERIES, "readwrite", (store) => {
      store.clear();
      normalized.forEach((item) => store.put(item));
    });
  }

  async function getCourierDeliveries(courierName) {
    const all = await runTx(STORES.DELIVERIES, "readonly", (store) => store.getAll());
    if (!Array.isArray(all)) return [];
    return all.filter((item) => !courierName || item._courier === courierName);
  }

  async function clearCourierDeliveries() {
    await runTx(STORES.DELIVERIES, "readwrite", (store) => store.clear());
  }

  // ---- Cola local de acciones "Entregado" (sin duplicados por cliente_id) ----

  async function enqueueDeliveredAction(entry) {
    await runTx(STORES.QUEUE, "readwrite", (store) => {
      store.put({
        ...entry,
        queued_at: entry.queued_at || new Date().toISOString(),
        attempts: Number.isFinite(entry.attempts) ? entry.attempts : 0
      });
    });
  }

  async function getQueuedActions() {
    const all = await runTx(STORES.QUEUE, "readonly", (store) => store.getAll());
    if (!Array.isArray(all)) return [];
    return all.sort((a, b) => String(a.queued_at || "").localeCompare(String(b.queued_at || "")));
  }

  async function removeQueuedAction(clienteId) {
    await runTx(STORES.QUEUE, "readwrite", (store) => store.delete(clienteId));
  }

  async function updateQueuedAction(entry) {
    await runTx(STORES.QUEUE, "readwrite", (store) => store.put(entry));
  }

  async function clearQueue() {
    await runTx(STORES.QUEUE, "readwrite", (store) => store.clear());
  }

  // ---- Cola local de ubicaciones agregadas por el mensajero sin conexión ----

  async function enqueueLocationAction(entry) {
    await runTx(STORES.LOCATIONS, "readwrite", (store) => {
      store.put({
        ...entry,
        queued_at: entry.queued_at || new Date().toISOString(),
        attempts: Number.isFinite(entry.attempts) ? entry.attempts : 0
      });
    });
  }

  async function getQueuedLocationActions() {
    const all = await runTx(STORES.LOCATIONS, "readonly", (store) => store.getAll());
    if (!Array.isArray(all)) return [];
    return all.sort((a, b) => String(a.queued_at || "").localeCompare(String(b.queued_at || "")));
  }

  async function removeQueuedLocationAction(clienteId) {
    await runTx(STORES.LOCATIONS, "readwrite", (store) => store.delete(clienteId));
  }

  async function updateQueuedLocationAction(entry) {
    await runTx(STORES.LOCATIONS, "readwrite", (store) => store.put(entry));
  }

  async function clearLocationQueue() {
    await runTx(STORES.LOCATIONS, "readwrite", (store) => store.clear());
  }

  // ---- Efectivo cobrado en el turno actual (solo local, informativo) ----

  async function putCashEntry(entry) {
    if (!entry || !entry.entrega_id) return;
    await runTx(STORES.CASH, "readwrite", (store) => {
      store.put({
        ...entry,
        hora: entry.hora || new Date().toISOString()
      });
    });
  }

  async function getCashEntries(userId) {
    const all = await runTx(STORES.CASH, "readonly", (store) => store.getAll());
    if (!Array.isArray(all)) return [];
    return all
      .filter((item) => !userId || item.user_id === userId)
      .sort((a, b) => String(a.hora || "").localeCompare(String(b.hora || "")));
  }

  async function deleteCashEntry(entregaId) {
    if (!entregaId) return;
    await runTx(STORES.CASH, "readwrite", (store) => store.delete(entregaId));
  }

  async function putManyCashEntries(entries) {
    if (!Array.isArray(entries) || !entries.length) return;
    await runTx(STORES.CASH, "readwrite", (store) => {
      entries.forEach((entry) => {
        if (entry && entry.entrega_id) store.put(entry);
      });
    });
  }

  async function clearCashEntries() {
    await runTx(STORES.CASH, "readwrite", (store) => store.clear());
  }

  // ---- Metadatos (sesión offline, última sincronización, IDs conocidos) ----

  async function setMeta(key, value) {
    await runTx(STORES.META, "readwrite", (store) => store.put({ key, value }));
  }

  async function getMeta(key) {
    const row = await runTx(STORES.META, "readonly", (store) => store.get(key));
    return row ? row.value : null;
  }

  async function deleteMeta(key) {
    await runTx(STORES.META, "readwrite", (store) => store.delete(key));
  }

  async function clearAllOfflineData() {
    await Promise.all([
      clearCourierDeliveries(),
      clearQueue(),
      clearLocationQueue(),
      clearCashEntries(),
      runTx(STORES.META, "readwrite", (store) => store.clear())
    ]);
  }

  window.OfflineDB = Object.freeze({
    saveCourierDeliveries,
    getCourierDeliveries,
    clearCourierDeliveries,
    enqueueDeliveredAction,
    getQueuedActions,
    removeQueuedAction,
    updateQueuedAction,
    clearQueue,
    enqueueLocationAction,
    getQueuedLocationActions,
    removeQueuedLocationAction,
    updateQueuedLocationAction,
    clearLocationQueue,
    putCashEntry,
    getCashEntries,
    deleteCashEntry,
    putManyCashEntries,
    clearCashEntries,
    setMeta,
    getMeta,
    deleteMeta,
    clearAllOfflineData
  });
})();
