import { CameraView, useCameraPermissions } from 'expo-camera';
import * as Network from 'expo-network';
import { useEffect, useMemo, useState } from 'react';
import {
    ActivityIndicator,
    Alert,
    Dimensions,
    Linking,
    Pressable,
    SafeAreaView,
    ScrollView,
    StyleSheet,
    Text,
    TextInput,
    View,
    Modal
} from 'react-native';

const STORAGE_API_KEY = 'barril_api_url';
const STORAGE_WAITER_KEY = 'barril_waiter_name';
const STORAGE_DRAFT_ORDER_KEY = 'barril_draft_order';
const ENV_API_URL = typeof globalThis.process !== 'undefined'
  ? globalThis.process.env?.EXPO_PUBLIC_API_URL ?? ''
  : '';
const TABLE_OPTIONS = Array.from({ length: 16 }, (_, index) => String(index + 1));
const SERVICE_OPTIONS = [
  { id: 'mesa', label: 'Mesa' },
  { id: 'para_llevar', label: 'Para llevar' }
];
const PROMO_UNLOCK_PIN = '0000';
const PROMO_RULES = {
  'promo-martes-goce': { weekday: 1, dayLabel: 'Lunes' },
  'promo-lunes-costillitas': { weekday: 2, dayLabel: 'Martes' },
  'promo-miercoles-coronar': { weekday: 3, dayLabel: 'Miércoles', noTakeaway: true },
  'promo-jueves-comer-bien': { weekday: 4, dayLabel: 'Jueves' },
  'promo-mes-pernil': { weekday: null, dayLabel: 'Promo del mes' },
};

function guayaquilWeekday() {
  const short = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Guayaquil',
    weekday: 'short',
  }).format(new Date());
  return { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[short] ?? new Date().getDay();
}

function promosAlreadyOnOrder(quantityMap) {
  const unlocked = {};
  for (const [id, quantity] of Object.entries(quantityMap || {})) {
    if (PROMO_RULES[id] && Number(quantity) > 0) unlocked[id] = true;
  }
  return unlocked;
}

const fallbackStorage = (() => {
  const memory = new Map();
  return {
    async getItem(key) {
      return memory.has(key) ? memory.get(key) : null;
    },
    async setItem(key, value) {
      memory.set(key, String(value));
    },
    async removeItem(key) {
      memory.delete(key);
    }
  };
})();

let storageModule = null;

function getStorage() {
  if (storageModule) return storageModule;

  try {
    // Lazy require keeps the app alive if the native module is unavailable in a broken build.
    // In that case we fall back to in-memory storage instead of crashing on startup.
    // eslint-disable-next-line global-require
    storageModule = require('@react-native-async-storage/async-storage').default;
  } catch (error) {
    console.warn('AsyncStorage unavailable, using in-memory fallback.', error);
    storageModule = fallbackStorage;
  }

  return storageModule;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 2500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function getLanPrefix(ipAddress) {
  const parts = ipAddress?.split('.') ?? [];
  if (parts.length !== 4) return null;
  return `${parts[0]}.${parts[1]}.${parts[2]}`;
}

function buildCandidates(localIp, gatewayIp) {
  const candidates = [];

  if (ENV_API_URL) {
    candidates.push(ENV_API_URL);
  }

  const pushHost = (host) => {
    if (!host) return;
    candidates.push(`http://${host}:4000`);
  };

  pushHost(gatewayIp);

  const prefix = getLanPrefix(localIp);
  if (prefix) {
    for (let suffix = 2; suffix <= 254; suffix++) {
      if (`${prefix}.${suffix}` !== localIp) {
        pushHost(`${prefix}.${suffix}`);
      }
    }
  }

  return [...new Set(candidates)];
}

async function isBarrilServer(apiUrl) {
  try {
    const response = await fetchWithTimeout(`${apiUrl}/health`);
    if (!response.ok) return false;
    const payload = await response.json();
    return payload?.service === 'asados-en-el-barril-server';
  } catch {
    return false;
  }
}

async function discoverServer() {
  const storedApi = await getStorage().getItem(STORAGE_API_KEY);
  if (storedApi && (await isBarrilServer(storedApi))) {
    return storedApi;
  }

  const localIp = await Network.getIpAddressAsync().catch(() => '');
  const gatewayIp = await Network.getGatewayIPAddressAsync().catch(() => '');
  const candidates = buildCandidates(localIp, gatewayIp);

  const batchSize = 24;
  for (let offset = 0; offset < candidates.length; offset += batchSize) {
    const batch = candidates.slice(offset, offset + batchSize);
    const hits = await Promise.all(
      batch.map(async (candidate) => ((await isBarrilServer(candidate)) ? candidate : null))
    );
    const found = hits.find(Boolean);
    if (found) {
      await getStorage().setItem(STORAGE_API_KEY, found);
      return found;
    }
  }

  throw new Error('No se encontro la laptop en esta red WiFi.');
}

function formatCurrency(value) {
  return new Intl.NumberFormat('es-EC', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  }).format(value ?? 0);
}

function isWeightedMenuItem(item) {
  return item?.pricingMode === 'weight';
}

export default function App() {
  const [restaurantName, setRestaurantName] = useState('Ahumarte');
  const [menu, setMenu] = useState([]);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [apiUrl, setApiUrl] = useState('');
  const [apiDraft, setApiDraft] = useState('');
  const [connecting, setConnecting] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const [waiterName, setWaiterName] = useState('');
  const [waiterDraft, setWaiterDraft] = useState('');
  const [waiterConfigured, setWaiterConfigured] = useState(false);
  const [showWaiterSettings, setShowWaiterSettings] = useState(false);
  const [clientName, setClientName] = useState('');
  const [serviceType, setServiceType] = useState('mesa');
  const [tableNumber, setTableNumber] = useState('');
  const [commentDraft, setCommentDraft] = useState('');
  const [itemNotes, setItemNotes] = useState({});
  const [quantities, setQuantities] = useState({});
  const [originalQuantities, setOriginalQuantities] = useState({});
  const [pendingOrders, setPendingOrders] = useState([]);
  const [selectedOrderId, setSelectedOrderId] = useState(null);
  const [summaryMinimized, setSummaryMinimized] = useState(false);
  const [status, setStatus] = useState('');
  const [unlockedPromoIds, setUnlockedPromoIds] = useState({});
  const [promoPinItemId, setPromoPinItemId] = useState(null);
  const [promoPinDraft, setPromoPinDraft] = useState('');
  const [promoPinError, setPromoPinError] = useState('');
  const [hasDraft, setHasDraft] = useState(false);
  const [showOpenOrders, setShowOpenOrders] = useState(true);
  const [showConnectionTools, setShowConnectionTools] = useState(true);

  const selectedCount = useMemo(
    () => Object.values(quantities).reduce((sum, quantity) => sum + Number(quantity || 0), 0),
    [quantities]
  );

  const MENU_SECTION_ORDER = [
    { group: '', category: 'ENTRADAS' },
    { group: '', category: 'BEBIDAS' },
    { group: '', category: 'POSTRES' },
    { group: '', category: 'PORCIONES' },
    { group: '', category: 'PICADITAS' },
    { group: '', category: 'ESPECIALES DE LA CASA' },
    { group: '', category: 'HAMBURGUESAS' },
    { group: '', category: 'CORTES AHUMADOS' },
    { group: '', category: 'CORTES ASADOS' },
    { group: '', category: 'POLLO' },
    { group: '', category: 'EXTRAS' },
    { group: '', category: 'PARA LLEVAR' },
    { group: '', category: 'PROMOCIONES' },
  ];

  const menuSections = useMemo(() => {
    const grouped = new Map();
    for (const item of menu) {
      const group = item.menuGroup || '';
      const category = item.category || 'Sin categoria';
      const key = `${group}::${category}`;
      if (!grouped.has(key)) {
        grouped.set(key, { kind: 'section', key, group, category, items: [] });
      }
      grouped.get(key).items.push(item);
    }

    const orderedKeys = MENU_SECTION_ORDER.map(({ group, category }) => `${group}::${category}`);
    return [...grouped.values()].sort((left, right) => {
      const ia = orderedKeys.indexOf(left.key);
      const ib = orderedKeys.indexOf(right.key);
      const ra = ia === -1 ? 999 : ia;
      const rb = ib === -1 ? 999 : ib;
      if (ra !== rb) return ra - rb;
      return left.category.localeCompare(right.category);
    });
  }, [menu]);

  const [menuQuery, setMenuQuery] = useState('');
  const [collapsedSections, setCollapsedSections] = useState({});

  const filteredMenuSections = useMemo(() => {
    const q = (menuQuery || '').trim().toLowerCase();
    if (!q) return menuSections;
    const matched = menuSections
      .map((section) => {
        if (section.kind === 'divider') return section;
        return {
          ...section,
          items: section.items.filter((it) => (it.name || '').toLowerCase().includes(q))
        };
      })
      .filter((section) => section.kind === 'divider' || (section.items || []).length > 0);

    return matched.filter((section, index, list) => {
      if (section.kind !== 'divider') return true;
      return list.slice(index + 1).some((next) => next.kind !== 'divider' && next.group === section.group);
    });
  }, [menuSections, menuQuery]);

  useEffect(() => {
    // initialize collapsed state to true (closed) for each category
    if (!menuSections || menuSections.length === 0) return;
    setCollapsedSections((cur) => {
      // if already initialized, keep existing state
      if (Object.keys(cur).length > 0) return cur;
      const next = {};
      for (const s of menuSections) {
        if (s.kind === 'divider') continue;
        next[s.key] = true;
      }
      return next;
    });
  }, [menuSections]);

  function toggleSection(category) {
    setCollapsedSections((cur) => ({ ...cur, [category]: !cur[category] }));
  }

  const editingOrder = useMemo(
    () => pendingOrders.find((order) => order.id === selectedOrderId) ?? null,
    [pendingOrders, selectedOrderId]
  );

  const liveOrderSummary = useMemo(() => {
    if (!selectedOrderId) return [];
    const menuById = new Map((menu || []).map((item) => [item.id, item]));
    const ids = new Set([
      ...Object.keys(quantities || {}),
      ...Object.keys(originalQuantities || {}),
    ]);
    return [...ids]
      .map((id) => {
        const qty = Number(quantities[id] ?? 0);
        const original = Number(originalQuantities[id] ?? 0);
        if (qty <= 0 && original <= 0) return null;
        const menuItem = menuById.get(id);
        return {
          id,
          name: menuItem?.name ?? id,
          category: menuItem?.category ?? '',
          quantity: qty,
          original,
          delta: qty - original,
        };
      })
      .filter(Boolean)
      .sort((a, b) => {
        if (a.quantity <= 0 && b.quantity > 0) return 1;
        if (b.quantity <= 0 && a.quantity > 0) return -1;
        return a.name.localeCompare(b.name);
      });
  }, [selectedOrderId, quantities, originalQuantities, menu]);

  const liveSummaryCount = useMemo(
    () => liveOrderSummary.reduce((sum, row) => sum + Math.max(0, Number(row.quantity || 0)), 0),
    [liveOrderSummary]
  );

  async function loadMenu() {
    try {
      const response = await fetch(`${apiUrl}/api/menu`);
      const data = await response.json();
      setRestaurantName(data.restaurantName);
      setMenu(data.menu);
    } catch (error) {
      console.error(error);
      setStatus('No se pudo conectar con el servidor.');
    }
  }

  async function loadOpenOrders() {
    try {
      const response = await fetch(`${apiUrl}/api/orders?status=pending`);
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.message ?? 'No se pudieron cargar las comandas.');
      }
      setPendingOrders((Array.isArray(data) ? data : []).filter((order) => order.status === 'pending' || order.status === 'partial'));
    } catch (error) {
      setStatus(error.message);
    }
  }

  async function connectToServer(nextApiUrl, options = {}) {
    const normalizedApiUrl = nextApiUrl.trim().replace(/\/$/, '');
    if (!normalizedApiUrl) {
      throw new Error('Escribe la URL del servidor.');
    }

    let response;
    try {
      response = await fetchWithTimeout(`${normalizedApiUrl}/health`);
    } catch (error) {
      throw new Error(`No se pudo conectar con ese servidor: ${error.message}`, { cause: error });
    }

    if (!response.ok) {
      throw new Error(`El servidor respondió con error HTTP ${response.status}.`);
    }

    const payload = await response.json().catch(() => null);
    if (payload?.service !== 'asados-en-el-barril-server') {
      throw new Error('La URL responde, pero no parece ser el servidor de Barril.');
    }

    if (options.persist) {
      await getStorage().setItem(STORAGE_API_KEY, normalizedApiUrl);
    }

    setApiUrl(normalizedApiUrl);
    setApiDraft(normalizedApiUrl);
    await syncWaiterProfile(normalizedApiUrl);
    await loadDraftOrder();
    return normalizedApiUrl;
  }

  async function saveDraftOrder(overrides = {}) {
    const draft = {
      clientName: overrides.clientName ?? clientName,
      serviceType: overrides.serviceType ?? serviceType,
      tableNumber: overrides.tableNumber ?? tableNumber,
      commentDraft: overrides.commentDraft ?? commentDraft,
      quantities: overrides.quantities ?? quantities,
      itemNotes: overrides.itemNotes ?? itemNotes,
      originalQuantities: overrides.originalQuantities ?? originalQuantities,
      selectedOrderId: Object.prototype.hasOwnProperty.call(overrides, 'selectedOrderId')
        ? overrides.selectedOrderId
        : selectedOrderId,
    };
    await getStorage().setItem(STORAGE_DRAFT_ORDER_KEY, JSON.stringify(draft));
    setHasDraft(true);
  }

  async function loadDraftOrder() {
    try {
      const stored = await getStorage().getItem(STORAGE_DRAFT_ORDER_KEY);
      if (stored) {
        const draft = JSON.parse(stored);
        if (
          draft.clientName ||
          draft.serviceType ||
          draft.tableNumber ||
          draft.commentDraft ||
          Object.keys(draft.quantities || {}).length > 0 ||
          Object.keys(draft.itemNotes || {}).length > 0
        ) {
          setClientName(draft.clientName || '');
          setServiceType(draft.serviceType || 'mesa');
          setTableNumber(draft.tableNumber || '');
          setCommentDraft(draft.commentDraft || '');
          setQuantities(draft.quantities || {});
          setItemNotes(draft.itemNotes || {});
          setOriginalQuantities(draft.originalQuantities || {});
          setSelectedOrderId(draft.selectedOrderId || null);
          setHasDraft(true);
        }
      }
    } catch (error) {
      console.error('Error loading draft:', error);
    }
  }

  async function clearDraftOrder() {
    await getStorage().removeItem(STORAGE_DRAFT_ORDER_KEY);
    setHasDraft(false);
  }

  async function syncWaiterProfile(api) {
    const storedWaiterName = (await getStorage().getItem(STORAGE_WAITER_KEY)) ?? '';
    if (!storedWaiterName.trim()) {
      setWaiterName('');
      setWaiterDraft('');
      setWaiterConfigured(false);
      return;
    }

    try {
      const response = await fetch(`${api}/api/waiters/validate?name=${encodeURIComponent(storedWaiterName)}`);
      const payload = await response.json();

      if (!response.ok || !payload.authorized) {
        await getStorage().removeItem(STORAGE_WAITER_KEY);
        setWaiterName('');
        setWaiterDraft('');
        setWaiterConfigured(false);
        setStatus('El mesero guardado ya no esta autorizado. Registralo de nuevo en la laptop.');
        return;
      }

      const displayName = payload.waiter?.displayName ?? storedWaiterName.trim();
      setWaiterName(displayName);
      setWaiterDraft(displayName);
      setWaiterConfigured(true);
    } catch {
      setWaiterName(storedWaiterName.trim());
      setWaiterDraft(storedWaiterName.trim());
      setWaiterConfigured(true);
    }
  }

  async function saveWaiterProfile() {
    const nextName = waiterDraft.trim().replace(/\s+/g, ' ');
    if (!nextName) {
      setStatus('Escribe el nombre del mesero.');
      return;
    }

    if (!apiUrl) {
      setStatus('La app aun no encuentra la laptop en la red.');
      return;
    }

    setSubmitting(true);
    try {
      const response = await fetch(`${apiUrl}/api/waiters`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: nextName })
      });
      const payload = await response.json();

      if (!response.ok) {
        throw new Error(payload.message ?? 'No se pudo autorizar el mesero.');
      }

      const displayName = payload.displayName ?? nextName;
      await getStorage().setItem(STORAGE_WAITER_KEY, displayName);
      setWaiterName(displayName);
      setWaiterDraft(displayName);
      setWaiterConfigured(true);
      setShowWaiterSettings(false);
      setStatus(`Mesero autorizado: ${displayName}`);
    } catch (error) {
      setStatus(error.message);
    } finally {
      setSubmitting(false);
    }
  }

  useEffect(() => {
    async function bootstrap() {
      try {
        setConnecting(true);
        setStatus('Buscando laptop en la red WiFi...');
        const storedApi = await getStorage().getItem(STORAGE_API_KEY);
        if (storedApi) {
          setApiDraft(storedApi);
        }
        const discoveredApi = await discoverServer();
        await connectToServer(discoveredApi);
        setStatus(`Conectado a ${discoveredApi}`);
      } catch (error) {
        setStatus(error.message);
      } finally {
        setConnecting(false);
      }
    }

    bootstrap();
  }, []);

  async function retryAutoConnection() {
    setConnecting(true);
    setStatus('Buscando laptop en la red WiFi...');
    try {
      const discoveredApi = await discoverServer();
      await connectToServer(discoveredApi);
      setStatus(`Conectado a ${discoveredApi}`);
    } catch (error) {
      setStatus(error.message);
    } finally {
      setConnecting(false);
    }
  }

  async function saveManualServer() {
    setConnecting(true);
    setStatus('Probando servidor...');
    try {
      const normalizedApiUrl = await connectToServer(apiDraft, { persist: true });
      setStatus(`Conectado a ${normalizedApiUrl}`);
    } catch (error) {
      setStatus(error.message);
    } finally {
      setConnecting(false);
    }
  }

  async function requestScannerPermission() {
    try {
      const response = cameraPermission?.granted ? cameraPermission : await requestCameraPermission();
      return Boolean(response?.granted);
    } catch (error) {
      console.error(error);
      return false;
    }
  }

  async function handleBarCodeScanned({ data }) {
    setScanning(false);
    if (!data || typeof data !== 'string') {
      setStatus('QR no valido. Intenta de nuevo.');
      return;
    }

    const scanned = data.trim();
    if (!/^https?:\/\//i.test(scanned)) {
      setStatus('El QR no contiene una URL valida.');
      return;
    }

    try {
      setConnecting(true);
      await connectToServer(scanned, { persist: true });
      setStatus(`Conectado a ${scanned}`);
    } catch (err) {
      setStatus(err.message);
    } finally {
      setConnecting(false);
    }
  }

  useEffect(() => {
    if (!apiUrl) return;
    setLoading(true);
    Promise.all([loadMenu(), loadOpenOrders()]).finally(() => setLoading(false));
  }, [apiUrl]);

  useEffect(() => {
    if (clientName || tableNumber || commentDraft.trim() || Object.keys(quantities).length > 0) {
      saveDraftOrder();
    }
  }, [clientName, serviceType, tableNumber, commentDraft]);

  function selectServiceType(nextType) {
    const nextTable =
      nextType === 'para_llevar'
        ? 'PARA LLEVAR'
        : TABLE_OPTIONS.includes(tableNumber)
          ? tableNumber
          : '';
    setServiceType(nextType);
    setTableNumber(nextTable);
    saveDraftOrder({ serviceType: nextType, tableNumber: nextTable });
  }

  function promoIsOpen(id) {
    const rule = PROMO_RULES[id];
    if (!rule || rule.weekday == null) return true;
    return rule.weekday === guayaquilWeekday() || Boolean(unlockedPromoIds[id]);
  }

  function askPromoPin(id) {
    setPromoPinItemId(id);
    setPromoPinDraft('');
    setPromoPinError('');
  }

  function confirmPromoPin() {
    if (`${promoPinDraft}`.trim() !== PROMO_UNLOCK_PIN) {
      setPromoPinError('PIN incorrecto.');
      return;
    }
    const id = promoPinItemId;
    setUnlockedPromoIds((current) => ({ ...current, [id]: true }));
    setPromoPinItemId(null);
    setPromoPinDraft('');
    setPromoPinError('');
    setQuantities((current) => {
      const next = Math.max(0, Number(current[id] ?? 0) + 1);
      return { ...current, [id]: next };
    });
    saveDraftOrder();
  }

  function changeQuantity(id, delta) {
    const rule = PROMO_RULES[id];
    if (delta > 0 && rule?.noTakeaway && serviceType === 'para_llevar') {
      Alert.alert('Promo', 'Para coronar no aplica para llevar ni domicilio.');
      return;
    }
    if (delta > 0 && rule && !promoIsOpen(id)) {
      askPromoPin(id);
      return;
    }
    setQuantities((current) => {
      const next = Math.max(0, Number(current[id] ?? 0) + delta);
      const updated = { ...current, [id]: next === 0 ? undefined : next };
      saveDraftOrder();
      return updated;
    });
  }

  function sameWaiter(left, right) {
    const normalize = (value) => `${value ?? ''}`.trim().replace(/\s+/g, ' ').toLowerCase();
    const owner = normalize(left);
    const editor = normalize(right);
    return owner.length > 0 && owner === editor;
  }

  function canEditOrder(order) {
    return sameWaiter(order?.waiterName, waiterName);
  }

  useEffect(() => {
    if (!waiterConfigured || !selectedOrderId || pendingOrders.length === 0) return;
    const order = pendingOrders.find((item) => item.id === selectedOrderId);
    if (!order || canEditOrder(order)) return;
    resetDraft();
    setStatus(`La cuenta ${order.id} es de ${order.waiterName}. Solo puedes verla.`);
  }, [waiterConfigured, selectedOrderId, pendingOrders, waiterName]);

  function showOrderPreview(order) {
    const lines = (order.items || [])
      .map((item) => `${item.quantity} x ${item.name}`)
      .join('\n');
    const owner = order.waiterName || 'quien la abrió';
    Alert.alert(
      order.clientName || order.id,
      `Mesa ${order.tableNumber || '-'}\nMesero: ${owner}\n\n${lines || 'Sin productos'}\n\nSolo ${owner} puede agregar o quitar.`,
    );
  }

  function startOrderEdition(order) {
    const nextQuantities = order.items.reduce((acc, item) => {
      acc[item.menuItemId] = Number(item.quantity) || 0;
      return acc;
    }, {});
    const nextItemNotes = order.items.reduce((acc, item) => {
      const note = String(item.notes ?? '').trim();
      if (note) {
        acc[item.menuItemId] = note;
      }
      return acc;
    }, {});

    const tableUpper = String(order.tableNumber ?? '').toUpperCase();
    const inferredService =
      order.serviceType ??
      (tableUpper.includes('DOMICILIO') ||
      tableUpper.includes('PARA LLEVAR') ||
      tableUpper === 'LLEVAR'
        ? 'para_llevar'
        : 'mesa');

    setSelectedOrderId(order.id);
    setSummaryMinimized(false);
    setClientName(order.clientName ?? '');
    setServiceType(inferredService);
    setTableNumber(order.tableNumber ?? '');
    setCommentDraft('');
    setItemNotes(nextItemNotes);
    setQuantities(nextQuantities);
    setOriginalQuantities(nextQuantities);
    setUnlockedPromoIds(promosAlreadyOnOrder(nextQuantities));
    saveDraftOrder({
      clientName: order.clientName ?? '',
      serviceType: inferredService,
      tableNumber: order.tableNumber ?? '',
      commentDraft: '',
      quantities: nextQuantities,
      itemNotes: nextItemNotes,
      originalQuantities: nextQuantities,
      selectedOrderId: order.id,
    });
    setStatus(`Editando ${order.id}. Los cambios actualizaran la misma cuenta.`);
  }

  function resetDraft() {
    setSelectedOrderId(null);
    setSummaryMinimized(false);
    setClientName('');
    setServiceType('mesa');
    setTableNumber('');
    setCommentDraft('');
    setItemNotes({});
    setQuantities({});
    setOriginalQuantities({});
    setUnlockedPromoIds({});
    clearDraftOrder();
  }

  function setItemNote(menuItemId, text) {
    setItemNotes((current) => {
      const nextValue = text.slice(0, 240);
      const next = { ...current };
      if (!nextValue) {
        delete next[menuItemId];
      } else {
        next[menuItemId] = nextValue;
      }
      saveDraftOrder({ itemNotes: next });
      return next;
    });
  }

  function openWaiterSettings() {
    setWaiterDraft(waiterName);
    setShowWaiterSettings(true);
  }

  function closeWaiterSettings() {
    setWaiterDraft(waiterName);
    setShowWaiterSettings(false);
  }

  async function submitOrder() {
    const items = Object.entries(quantities)
      .filter(([, quantity]) => Number(quantity) > 0)
      .map(([menuItemId, quantity]) => {
        const note = String(itemNotes[menuItemId] ?? '').trim();
        return {
          menuItemId,
          quantity: Number(quantity),
          ...(note ? { notes: note } : {})
        };
      });
    const comment = commentDraft.trim();

    if (!waiterConfigured || !waiterName.trim()) {
      setStatus('Primero registra y autoriza el mesero de este dispositivo.');
      return;
    }

    if (!clientName.trim() || items.length === 0) {
      setStatus('Completa cliente y al menos un producto.');
      return;
    }

    const blockedPromo = items.find((item) => {
      const rule = PROMO_RULES[item.menuItemId];
      if (!rule) return false;
      if (rule.noTakeaway && serviceType === 'para_llevar') return true;
      const original = Number(originalQuantities[item.menuItemId] ?? 0);
      return item.quantity > original && !promoIsOpen(item.menuItemId);
    });
    if (blockedPromo) {
      const rule = PROMO_RULES[blockedPromo.menuItemId];
      setStatus(
        rule?.noTakeaway && serviceType === 'para_llevar'
          ? 'Para coronar no aplica para llevar ni domicilio.'
          : 'Esa promo no es de hoy. Pide el PIN del administrador.'
      );
      return;
    }

    if (serviceType === 'mesa') {
      if (!tableNumber.trim()) {
        setStatus('Selecciona una mesa entre 1 y 16.');
        return;
      }
      if (!TABLE_OPTIONS.includes(tableNumber)) {
        setStatus('Selecciona una mesa valida entre 1 y 16.');
        return;
      }
    } else if (!tableNumber.trim()) {
      setStatus('Selecciona el tipo de pedido para llevar.');
      return;
    }

    if (!apiUrl) {
      setStatus('La app aun no encuentra la laptop en la red.');
      return;
    }

    setSubmitting(true);
    setStatus(selectedOrderId ? 'Actualizando comanda...' : 'Enviando comanda...');

    try {
      const response = await fetch(
        selectedOrderId ? `${apiUrl}/api/orders/${selectedOrderId}` : `${apiUrl}/api/orders`,
        {
          method: selectedOrderId ? 'PATCH' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            waiterName,
            clientName,
            tableNumber,
            serviceType,
            items,
            comment
          })
        }
      );

      const payload = await response.json();

      if (!response.ok) {
        const serverMessage = payload.message ?? 'No se pudo enviar la comanda.';
        if (response.status === 403 && /no autorizado/i.test(serverMessage)) {
          await getStorage().removeItem(STORAGE_WAITER_KEY);
          setWaiterName('');
          setWaiterDraft('');
          setWaiterConfigured(false);
        }
        throw new Error(serverMessage);
      }

      const wasEditing = Boolean(selectedOrderId);
      resetDraft();
      await loadOpenOrders();
      setStatus(
        wasEditing
          ? 'Comanda actualizada en la laptop.'
          : payload.printer?.printed
            ? 'Comanda enviada y ticket impreso.'
            : 'Comanda enviada.'
      );
      Alert.alert(
        wasEditing ? 'Comanda actualizada' : 'Pedido enviado',
        wasEditing
          ? 'La cuenta se actualizo sin crear una nueva.'
          : payload.printer?.printed
            ? 'Ticket de cocina impreso.'
            : 'Pedido recibido por la caja.'
      );
    } catch (error) {
      setStatus(error.message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <SafeAreaView style={styles.safeArea}>
      <ScrollView contentContainerStyle={styles.container}>
        <View style={styles.hero}>
          <Text style={styles.heroEyebrow}>Panel movil de meseros</Text>
          <Text style={styles.heroTitle}>{restaurantName}</Text>
          <Text style={styles.heroSubtitle}>Toma pedidos sin precios y los envia en tiempo real a la caja.</Text>
        </View>

        <View style={styles.formCard}>
          <Text style={styles.sectionTitle}>Mesero del dispositivo</Text>
          <Text style={styles.serverBadge}>Este nombre se guarda una sola vez y viaja con cada comanda.</Text>
          {waiterConfigured ? (
            <View style={styles.waiterBanner}>
              <Text style={styles.waiterBannerText}>Conectado como {waiterName}</Text>
              <Pressable style={styles.waiterChangeButton} onPress={openWaiterSettings}>
                <Text style={styles.waiterChangeButtonText}>Ajustes</Text>
              </Pressable>
            </View>
          ) : (
            <>
              <TextInput
                value={waiterDraft}
                onChangeText={setWaiterDraft}
                placeholder="Nombre del mesero"
                placeholderTextColor="#8c7d6f"
                style={styles.input}
              />
              <Pressable style={styles.primaryButton} onPress={saveWaiterProfile} disabled={submitting}>
                <Text style={styles.primaryButtonText}>{submitting ? 'Guardando...' : 'Autorizar mesero'}</Text>
              </Pressable>
            </>
          )}
          {showWaiterSettings ? (
            <View style={styles.waiterSettingsCard}>
              <Text style={styles.waiterSettingsTitle}>Ajustes del mesero</Text>
              <TextInput
                value={waiterDraft}
                onChangeText={setWaiterDraft}
                placeholder="Nuevo nombre del mesero"
                placeholderTextColor="#8c7d6f"
                style={styles.input}
              />
              <View style={styles.waiterSettingsActions}>
                <Pressable style={styles.primaryButton} onPress={saveWaiterProfile} disabled={submitting}>
                  <Text style={styles.primaryButtonText}>{submitting ? 'Guardando...' : 'Guardar cambio'}</Text>
                </Pressable>
                <Pressable style={styles.secondaryButton} onPress={closeWaiterSettings}>
                  <Text style={styles.secondaryButtonText}>Cerrar</Text>
                </Pressable>
              </View>
            </View>
          ) : null}
        </View>

        <View style={styles.formCard}>
          <View style={styles.openOrdersHeader}>
            <View style={styles.openOrdersActions}>
              <Pressable onPress={() => setShowConnectionTools(!showConnectionTools)}>
                <Text style={styles.toggleIcon}>{showConnectionTools ? '▼' : '▶'}</Text>
              </Pressable>
              <Text style={styles.sectionTitle}>Datos de la comanda</Text>
            </View>
          </View>
          {showConnectionTools && (
            <>
              <Text style={styles.serverBadge}>Servidor: {apiUrl || 'Detectando laptop...'}</Text>
              <View style={styles.connectionTools}>
                <TextInput
                  value={apiDraft}
                  onChangeText={setApiDraft}
                  placeholder="http://192.168.100.15:4000"
                  placeholderTextColor="#8c7d6f"
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={styles.input}
                />
                <View style={styles.connectionActions}>
                  <Pressable style={styles.primaryButton} onPress={saveManualServer} disabled={connecting || submitting}>
                    <Text style={styles.primaryButtonText}>{connecting ? 'Probando...' : 'Usar URL manual'}</Text>
                  </Pressable>
                  <Pressable style={styles.secondaryButton} onPress={retryAutoConnection} disabled={connecting || submitting}>
                    <Text style={styles.secondaryButtonText}>Reintentar búsqueda</Text>
                  </Pressable>
                  <Pressable
                    style={styles.secondaryButton}
                    onPress={async () => {
                      const ok = await requestScannerPermission();
                      if (!ok) {
                        setStatus('Permiso para cámara denegado. Abre Ajustes y actívalo manualmente.');
                        return;
                      }
                      setScanning(true);
                    }}
                    disabled={connecting || submitting}
                  >
                    <Text style={styles.secondaryButtonText}>Escanear QR</Text>
                  </Pressable>
                </View>
              </View>
            </>
          )}
          {showConnectionTools && (
            <>
              {hasDraft && !editingOrder ? (
                <View style={styles.draftBanner}>
                  <View>
                    <Text style={styles.draftBannerTitle}>📝 Comanda en progreso</Text>
                {cameraPermission && !cameraPermission.granted ? (
                  <View style={styles.permissionCard}>
                    <Text style={styles.sectionTitle}>Cámara desactivada</Text>
                    <Text style={styles.serverBadge}>
                      Android bloqueó el permiso de cámara. Actívalo en Ajustes para usar el escáner QR.
                    </Text>
                    <View style={styles.permissionActions}>
                      <Pressable
                        style={styles.primaryButton}
                        onPress={async () => {
                          const ok = await requestScannerPermission();
                          if (ok) {
                            setStatus('Permiso de cámara concedido. Ya puedes escanear QR.');
                          }
                        }}
                      >
                        <Text style={styles.primaryButtonText}>Volver a pedir permiso</Text>
                      </Pressable>
                      <Pressable
                        style={styles.secondaryButton}
                        onPress={() => Linking.openSettings()}
                      >
                        <Text style={styles.secondaryButtonText}>Abrir ajustes</Text>
                      </Pressable>
                    </View>
                  </View>
                ) : null}
                    <Text style={styles.draftBannerText}>Tienes una comanda sin enviar.</Text>
                  </View>
                  <Pressable style={styles.discardDraftButton} onPress={resetDraft}>
                    <Text style={styles.discardDraftButtonText}>Descartar</Text>
                  </Pressable>
                </View>
              ) : null}
              {editingOrder ? (
                <View style={styles.editBanner}>
                  <Text style={styles.editBannerText}>
                    Editando {editingOrder.id}
                    {Array.isArray(editingOrder.comments) && editingOrder.comments.length > 0
                      ? ` · ${editingOrder.comments.length} comentario${editingOrder.comments.length === 1 ? '' : 's'}`
                      : ''}
                  </Text>
                  <Pressable style={styles.cancelEditButton} onPress={resetDraft}>
                    <Text style={styles.cancelEditButtonText}>Cancelar</Text>
                  </Pressable>
                </View>
              ) : null}
            </>
          )}
          <Text style={styles.waiterHint}>Mesero activo: {waiterName || 'sin autorizar'}</Text>
          <TextInput
            value={clientName}
            onChangeText={setClientName}
            placeholder="Nombre del cliente"
            placeholderTextColor="#8c7d6f"
            style={styles.input}
          />
          <Text style={styles.sectionTitle}>Tipo de pedido</Text>
          <View style={styles.tableGrid}>
            {SERVICE_OPTIONS.map((option) => (
              <Pressable
                key={option.id}
                style={[styles.tableChip, serviceType === option.id ? styles.tableChipActive : null]}
                onPress={() => selectServiceType(option.id)}
              >
                <Text
                  style={[
                    styles.tableChipText,
                    serviceType === option.id ? styles.tableChipTextActive : null
                  ]}
                >
                  {option.label}
                </Text>
              </Pressable>
            ))}
          </View>
          {serviceType === 'mesa' ? (
            <>
              <TextInput
                value={tableNumber}
                editable={false}
                placeholder="Selecciona mesa"
                placeholderTextColor="#8c7d6f"
                style={styles.input}
              />
              <View style={styles.tableGrid}>
                {TABLE_OPTIONS.map((table) => (
                  <Pressable
                    key={table}
                    style={[styles.tableChip, tableNumber === table ? styles.tableChipActive : null]}
                    onPress={() => {
                      setTableNumber(table);
                      saveDraftOrder({ tableNumber: table });
                    }}
                  >
                    <Text
                      style={[
                        styles.tableChipText,
                        tableNumber === table ? styles.tableChipTextActive : null
                      ]}
                    >
                      Mesa {table}
                    </Text>
                  </Pressable>
                ))}
              </View>
            </>
          ) : (
            <Text style={styles.serverBadge}>Pedido para llevar</Text>
          )}

          <View style={styles.commentCard}>
            <Text style={styles.sectionTitle}>
              Comentarios de la comanda
              {editingOrder && Array.isArray(editingOrder.comments) && editingOrder.comments.length > 0
                ? ` (${editingOrder.comments.length})`
                : ''}
            </Text>
            <Text style={styles.serverBadge}>
              {editingOrder ? 'Se agregara como un comentario nuevo al guardar la edición.' : 'Opcional: se enviara con la comanda.'}
            </Text>
            <TextInput
              value={commentDraft}
              onChangeText={setCommentDraft}
              placeholder="Ej: sin cebolla, salsa aparte, bien asado"
              placeholderTextColor="#8c7d6f"
              multiline
              numberOfLines={4}
              textAlignVertical="top"
              style={styles.commentInput}
            />
            {editingOrder && Array.isArray(editingOrder.comments) && editingOrder.comments.length > 0 ? (
              <View style={styles.commentHistory}>
                <Text style={styles.commentHistoryTitle}>Comentarios previos</Text>
                {editingOrder.comments.map((comment, index) => (
                  <View key={`${editingOrder.id}-comment-${index}`} style={styles.commentHistoryItem}>
                    <Text style={styles.commentHistoryText}>{comment.text}</Text>
                    <Text style={styles.commentHistoryMeta}>
                      {comment.author || 'Mesero'} · {new Date(comment.createdAt).toLocaleString('es-CO')}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}
          </View>
        </View>

        <View style={styles.formCard}>
          <View style={styles.openOrdersHeader}>
            <View style={styles.openOrdersActions}>
              <Pressable onPress={() => setShowOpenOrders(!showOpenOrders)}>
                <Text style={styles.toggleIcon}>{showOpenOrders ? '▼' : '▶'}</Text>
              </Pressable>
              <Text style={styles.sectionTitle}>Comandas abiertas</Text>
            </View>
            <Pressable onPress={loadOpenOrders}>
              <Text style={styles.refreshOrdersText}>Actualizar</Text>
            </Pressable>
          </View>
          {showOpenOrders && (
            <>
              {pendingOrders.length === 0 ? (
                <Text style={styles.serverBadge}>No hay comandas abiertas.</Text>
              ) : (
                <View style={styles.openOrdersGrid}>
                  {pendingOrders.map((order) => {
                    const editable = canEditOrder(order);
                    return (
                    <Pressable
                      key={order.id}
                      style={[
                        styles.openOrderCard,
                        selectedOrderId === order.id ? styles.openOrderCardActive : null,
                        editable ? null : styles.openOrderCardLocked,
                      ]}
                      onPress={() => (editable ? startOrderEdition(order) : showOrderPreview(order))}
                    >
                      <Text style={editable ? styles.openOrderOwnerBadge : styles.openOrderLockedBadge}>
                        {editable ? 'Tu cuenta' : 'Solo ver'}
                      </Text>
                      {Array.isArray(order.comments) && order.comments.length > 0 ? (
                        <Text style={styles.openOrderCommentBadge}>
                          {order.comments.length} comentario{order.comments.length === 1 ? '' : 's'}
                        </Text>
                      ) : null}
                      <Text style={styles.openOrderTitle}>{order.clientName}</Text>
                      <Text style={styles.openOrderMeta}>{order.id} · Mesa {order.tableNumber}</Text>
                      <Text style={styles.openOrderMeta}>Mesero: {order.waiterName || 'sin nombre'}</Text>
                      <Text style={styles.openOrderMeta}>{order.items.length} items</Text>
                    </Pressable>
                    );
                  })}
                </View>
              )}
            </>
          )}
        </View>

        <View style={styles.menuHeader}>
          <Text style={styles.sectionTitle}>Menu por secciones</Text>
          <Text style={styles.counter}>{selectedCount} items</Text>
        </View>

        <TextInput
          value={menuQuery}
          onChangeText={setMenuQuery}
          placeholder="Buscar plato..."
          placeholderTextColor="#8c7d6f"
          style={styles.searchInput}
        />

        {loading || connecting ? <ActivityIndicator color="#1f8f73" /> : null}

        {filteredMenuSections.map((section) => {
          if (section.kind === 'divider') {
            return (
              <View key={section.key} style={styles.menuDivider}>
                <Text style={styles.menuDividerText}>{section.title}</Text>
              </View>
            );
          }

          const isSearching = (menuQuery || '').trim().length > 0;
          const isCollapsed = isSearching
            ? false
            : (collapsedSections[section.key] ?? section.category !== 'PROMOCIONES');
          return (
            <View key={section.key} style={styles.sectionCard}>
              <Pressable style={styles.sectionHeaderRow} onPress={() => toggleSection(section.key)}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.sectionCategory}>{section.category}</Text>
                  {section.category === 'PROMOCIONES' ? (
                    <Text style={styles.sectionHint}>Hoy se abre la del día. Las demás piden PIN.</Text>
                  ) : null}
                </View>
                <Text style={styles.sectionToggleText}>{isCollapsed ? '+' : '-'}</Text>
              </Pressable>

              {!isCollapsed && section.items.map((item) => (
                (() => {
                  const currentQuantity = Number(quantities[item.id] ?? 0);
                  const originalQuantity = Number(originalQuantities[item.id] ?? 0);
                  const isEdited = Boolean(selectedOrderId) && currentQuantity !== originalQuantity;
                  const itemNote = String(itemNotes[item.id] ?? '').trim();
                  const showItemNote = currentQuantity > 0 || itemNote.length > 0;
                  const promoRule = PROMO_RULES[item.id];
                  const promoLocked = Boolean(promoRule) && !promoIsOpen(item.id);
                  return (
                <View key={item.id} style={[styles.menuCard, isEdited ? styles.menuCardEdited : null, promoLocked ? styles.menuCardLocked : null]}>
                  <View style={[styles.menuMeta, isEdited ? styles.menuMetaEdited : null]}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.dishName}>{item.name}</Text>
                      {promoRule ? (
                        <Text style={promoLocked ? styles.promoLockLabel : styles.promoOpenLabel}>
                          {promoRule.noTakeaway ? 'No aplica domicilio · ' : ''}
                          {promoLocked
                            ? `Candado · ${promoRule.dayLabel}`
                            : promoRule.weekday == null || promoRule.weekday === guayaquilWeekday()
                              ? (promoRule.weekday == null ? promoRule.dayLabel : 'Hoy')
                              : `En este pedido · ${promoRule.dayLabel}`}
                        </Text>
                      ) : null}
                    </View>
                    {isWeightedMenuItem(item) ? (
                      <Text style={styles.weightedPrice}>Se cobra en caja</Text>
                    ) : (
                      <Text style={styles.price}>{formatCurrency(Number(item.price) || 0)}</Text>
                    )}
                  </View>

                  {isEdited ? <Text style={styles.changeTag}>Cambio pendiente</Text> : null}

                  <View style={styles.quantityRow}>
                    <Pressable style={styles.quantityButton} onPress={() => changeQuantity(item.id, -1)}>
                      <Text style={styles.quantityButtonText}>-</Text>
                    </Pressable>
                    <Text style={[styles.quantityValue, isEdited ? styles.quantityValueEdited : null]}>{quantities[item.id] ?? 0}</Text>
                    <Pressable
                      style={[styles.quantityButton, promoLocked ? styles.quantityButtonLocked : null]}
                      onPress={() => changeQuantity(item.id, 1)}
                    >
                      <Text style={styles.quantityButtonText}>{promoLocked ? '🔒' : '+'}</Text>
                    </Pressable>
                  </View>

                  {showItemNote ? (
                    <View style={styles.itemNoteBox}>
                      <Text style={styles.itemNoteLabel}>Nota del plato</Text>
                      <TextInput
                        value={itemNotes[item.id] ?? ''}
                        onChangeText={(text) => setItemNote(item.id, text)}
                        placeholder="Ej: sin cebolla, término medio..."
                        placeholderTextColor="#9a8b7d"
                        style={styles.itemNoteInput}
                        multiline
                        maxLength={240}
                      />
                    </View>
                  ) : null}
                </View>
                  );
                })()
              ))}
            </View>
          );
        })}

        <View style={styles.actionCard}>
          <View>
            <Text style={styles.actionLabel}>Estado</Text>
            <Text style={styles.statusText}>{status || 'Lista para enviar'}</Text>
          </View>
          <Pressable style={styles.primaryButton} onPress={submitOrder} disabled={submitting}>
            <Text style={styles.primaryButtonText}>
              {submitting ? 'Guardando...' : selectedOrderId ? 'Guardar cambios de comanda' : 'Enviar comanda'}
            </Text>
          </Pressable>
        </View>
      </ScrollView>
      {editingOrder ? (
        summaryMinimized ? (
          <Pressable
            style={styles.summaryDock}
            onPress={() => setSummaryMinimized(false)}
          >
            <Text style={styles.summaryDockTitle}>Resumen</Text>
            <Text style={styles.summaryDockCount}>{liveSummaryCount}</Text>
            <Text style={styles.summaryDockHint}>Abrir</Text>
          </Pressable>
        ) : (
          <View style={styles.summaryFloat} pointerEvents="box-none">
            <View style={styles.summaryCard}>
              <View style={styles.summaryHeader}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.summaryEyebrow}>Resumen en vivo</Text>
                  <Text style={styles.summaryTitle} numberOfLines={1}>
                    {editingOrder.clientName || editingOrder.id}
                  </Text>
                  <Text style={styles.summaryMeta}>
                    {editingOrder.id} · {editingOrder.tableNumber || 'Sin mesa'} · {liveSummaryCount} items
                  </Text>
                </View>
                <Pressable
                  style={styles.summaryMinimizeBtn}
                  onPress={() => setSummaryMinimized(true)}
                >
                  <Text style={styles.summaryMinimizeText}>Minimizar</Text>
                </Pressable>
              </View>

              <ScrollView
                style={styles.summaryList}
                nestedScrollEnabled
                showsVerticalScrollIndicator={false}
              >
                {liveOrderSummary.length === 0 ? (
                  <Text style={styles.summaryEmpty}>Sin productos en la comanda.</Text>
                ) : (
                  liveOrderSummary.map((row) => {
                    const removed = row.quantity <= 0 && row.original > 0;
                    const added = row.delta > 0;
                    const lowered = row.delta < 0 && row.quantity > 0;
                    return (
                      <View
                        key={row.id}
                        style={[
                          styles.summaryRow,
                          removed ? styles.summaryRowRemoved : null,
                          added ? styles.summaryRowAdded : null,
                          lowered ? styles.summaryRowChanged : null,
                        ]}
                      >
                        <View style={{ flex: 1 }}>
                          <Text
                            style={[
                              styles.summaryItemName,
                              removed ? styles.summaryItemRemoved : null,
                            ]}
                            numberOfLines={1}
                          >
                            {row.name}
                          </Text>
                          {row.category ? (
                            <Text style={styles.summaryItemCategory}>{row.category}</Text>
                          ) : null}
                        </View>
                        <Text style={styles.summaryQty}>
                          {removed ? 0 : row.quantity}
                          {row.delta !== 0 ? (
                            <Text style={styles.summaryDelta}>
                              {row.delta > 0 ? ` +${row.delta}` : ` ${row.delta}`}
                            </Text>
                          ) : null}
                        </Text>
                      </View>
                    );
                  })
                )}
              </ScrollView>
            </View>
          </View>
        )
      ) : null}
      {scanning ? (
        <View style={styles.scannerOverlay}>
          <CameraView
            facing="back"
            style={StyleSheet.absoluteFillObject}
            barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
            onBarcodeScanned={handleBarCodeScanned}
          />
          <View style={styles.scannerControls}>
            <Pressable style={styles.secondaryButton} onPress={() => setScanning(false)}>
              <Text style={styles.secondaryButtonText}>Cancelar</Text>
            </Pressable>
          </View>
        </View>
      ) : null}
      <Modal
        visible={Boolean(promoPinItemId)}
        transparent
        animationType="fade"
        onRequestClose={() => setPromoPinItemId(null)}
      >
        <View style={styles.pinBackdrop}>
          <View style={styles.pinCard}>
            <Text style={styles.pinTitle}>Promo de otro día</Text>
            <Text style={styles.pinNote}>
              {PROMO_RULES[promoPinItemId]?.dayLabel ?? 'Esta promo'} solo se usa con el PIN del administrador.
            </Text>
            <TextInput
              value={promoPinDraft}
              onChangeText={(text) => {
                setPromoPinDraft(text.replace(/\D/g, '').slice(0, 4));
                setPromoPinError('');
              }}
              placeholder="PIN"
              placeholderTextColor="#9a8b7d"
              keyboardType="number-pad"
              secureTextEntry
              maxLength={4}
              style={styles.pinInput}
            />
            {promoPinError ? <Text style={styles.pinError}>{promoPinError}</Text> : null}
            <View style={styles.pinActions}>
              <Pressable style={styles.secondaryButton} onPress={() => setPromoPinItemId(null)}>
                <Text style={styles.secondaryButtonText}>Cancelar</Text>
              </Pressable>
              <Pressable style={styles.primaryButton} onPress={confirmPromoPin}>
                <Text style={styles.primaryButtonText}>Abrir</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: '#f5efe8'
  },
  container: {
    padding: 16,
    gap: 14
  },
  hero: {
    backgroundColor: '#2f2319',
    borderRadius: 24,
    padding: 18
  },
  heroEyebrow: {
    color: '#f8d9b8',
    textTransform: 'uppercase',
    letterSpacing: 1.2,
    fontSize: 12,
    marginBottom: 8
  },
  heroTitle: {
    color: '#fff7ef',
    fontSize: 30,
    fontWeight: '800'
  },
  heroSubtitle: {
    marginTop: 8,
    color: '#f1ddcc',
    lineHeight: 20
  },
  formCard: {
    backgroundColor: '#fffaf4',
    borderRadius: 20,
    padding: 14,
    borderWidth: 1,
    borderColor: '#e8d8c6',
    gap: 10
  },
  permissionCard: {
    backgroundColor: '#fff3e6',
    borderRadius: 20,
    padding: 14,
    borderWidth: 1,
    borderColor: '#f0caa5',
    gap: 10
  },
  permissionActions: {
    gap: 10
  },
  sectionTitle: {
    fontSize: 18,
    fontWeight: '800',
    color: '#241c16'
  },
  input: {
    backgroundColor: '#fff',
    borderWidth: 1,
    borderColor: '#dcc8b3',
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 16,
    color: '#241c16'
  },
  searchInput: {
    backgroundColor: '#fff',
    borderWidth: 1,
    borderColor: '#dcc8b3',
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 10,
    fontSize: 14,
    color: '#241c16',
    marginTop: 8,
    marginBottom: 6
  },
  serverBadge: {
    color: '#6f5e4d',
    fontSize: 12,
    fontWeight: '700'
  },
  connectionTools: {
    gap: 10
  },
  connectionActions: {
    flexDirection: 'row',
    gap: 10,
    flexWrap: 'wrap'
  },
  waiterBanner: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#cfe8df',
    backgroundColor: '#eefaf5',
    padding: 10,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 10
  },
  waiterBannerText: {
    flex: 1,
    color: '#145f4b',
    fontWeight: '800'
  },
  waiterChangeButton: {
    backgroundColor: '#2f2319',
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8
  },
  waiterChangeButtonText: {
    color: '#fff',
    fontSize: 12,
    fontWeight: '800'
  },
  waiterSettingsCard: {
    marginTop: 10,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#e6d6c4',
    backgroundColor: '#fffdf9',
    padding: 12,
    gap: 10
  },
  waiterSettingsTitle: {
    color: '#2c221c',
    fontWeight: '800',
    fontSize: 14
  },
  waiterSettingsActions: {
    flexDirection: 'row',
    gap: 10,
    flexWrap: 'wrap'
  },
  secondaryButton: {
    backgroundColor: '#f2e7db',
    borderRadius: 16,
    paddingVertical: 14,
    paddingHorizontal: 18,
    alignItems: 'center'
  },
  secondaryButtonText: {
    color: '#2f2319',
    fontSize: 16,
    fontWeight: '800'
  },
  waiterHint: {
    color: '#6f5e4d',
    fontWeight: '700',
    paddingVertical: 2
  },
  editBanner: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#f3c89e',
    backgroundColor: '#fff2e5',
    padding: 10,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 10
  },
  editBannerText: {
    color: '#8b4d1d',
    fontWeight: '800',
    flex: 1
  },
  cancelEditButton: {
    backgroundColor: '#2f2319',
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8
  },
  cancelEditButtonText: {
    color: '#fff',
    fontWeight: '700',
    fontSize: 12
  },
  draftBanner: {
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#c9d8e6',
    backgroundColor: '#eef3f9',
    padding: 12,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 10
  },
  draftBannerTitle: {
    color: '#0d4a8f',
    fontWeight: '800',
    fontSize: 14
  },
  draftBannerText: {
    color: '#2c5aa0',
    fontWeight: '600',
    fontSize: 12,
    marginTop: 2
  },
  discardDraftButton: {
    backgroundColor: '#d32f2f',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8
  },
  discardDraftButtonText: {
    color: '#fff',
    fontWeight: '700',
    fontSize: 12
  },
  openOrdersHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between'
  },
  openOrdersActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8
  },
  toggleIcon: {
    fontSize: 14,
    color: '#2f2319',
    fontWeight: '800',
    paddingHorizontal: 4
  },
  refreshOrdersText: {
    color: '#1f8f73',
    fontWeight: '800'
  },
  openOrdersGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8
  },
  openOrderCard: {
    borderWidth: 1,
    borderColor: '#dcc8b3',
    borderRadius: 12,
    padding: 10,
    backgroundColor: '#fff',
    minWidth: '48%'
  },
  openOrderCommentBadge: {
    alignSelf: 'flex-start',
    marginBottom: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 999,
    backgroundColor: '#fff0e0',
    color: '#9a4f00',
    fontSize: 11,
    fontWeight: '800',
    textTransform: 'uppercase',
    letterSpacing: 0.6
  },
  openOrderCardActive: {
    borderColor: '#f08a24',
    backgroundColor: '#fff3e6'
  },
  openOrderCardLocked: {
    backgroundColor: '#f7f3ee'
  },
  openOrderOwnerBadge: {
    alignSelf: 'flex-start',
    marginBottom: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 999,
    backgroundColor: '#e5f6ef',
    color: '#0f7a52',
    fontSize: 11,
    fontWeight: '800',
    textTransform: 'uppercase',
    letterSpacing: 0.6
  },
  openOrderLockedBadge: {
    alignSelf: 'flex-start',
    marginBottom: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 999,
    backgroundColor: '#efe8df',
    color: '#6f5e4d',
    fontSize: 11,
    fontWeight: '800',
    textTransform: 'uppercase',
    letterSpacing: 0.6
  },
  openOrderTitle: {
    color: '#231a15',
    fontWeight: '800'
  },
  openOrderMeta: {
    marginTop: 2,
    color: '#6f5e4d',
    fontSize: 12,
    fontWeight: '700'
  },
  menuHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center'
  },
  tableGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8
  },
  commentCard: {
    backgroundColor: '#fff7ef',
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#ecd8c3',
    padding: 12,
    gap: 10
  },
  commentInput: {
    minHeight: 96,
    backgroundColor: '#fff',
    borderWidth: 1,
    borderColor: '#e4d2bf',
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 10,
    color: '#2f2319'
  },
  commentHistory: {
    gap: 8
  },
  commentHistoryTitle: {
    fontSize: 12,
    fontWeight: '700',
    color: '#7a5f49',
    textTransform: 'uppercase',
    letterSpacing: 0.8
  },
  commentHistoryItem: {
    backgroundColor: '#fff',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#eddcca',
    padding: 10,
    gap: 4
  },
  commentHistoryText: {
    color: '#2f2319',
    lineHeight: 19
  },
  commentHistoryMeta: {
    color: '#7b6857',
    fontSize: 12
  },
  tableChip: {
    borderWidth: 1,
    borderColor: '#dcc8b3',
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 8,
    backgroundColor: '#fff'
  },
  tableChipActive: {
    backgroundColor: '#2f2319',
    borderColor: '#2f2319'
  },
  tableChipText: {
    color: '#2f2319',
    fontWeight: '700',
    fontSize: 12
  },
  tableChipTextActive: {
    color: '#fff'
  },
  counter: {
    color: '#1f8f73',
    fontWeight: '800'
  },
  sectionCard: {
    gap: 8,
    marginBottom: 6
  },
  sectionCategory: {
    color: '#8f6d45',
    textTransform: 'uppercase',
    letterSpacing: 0.8,
    fontSize: 12,
    fontWeight: '800'
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center'
  },
  sectionToggleText: {
    color: '#8f6d45',
    fontWeight: '800',
    fontSize: 18
  },
  menuDivider: {
    marginTop: 18,
    marginBottom: 8,
    paddingVertical: 10,
    paddingHorizontal: 12,
    backgroundColor: '#1c140e',
    borderRadius: 12
  },
  menuDividerText: {
    color: '#fffaf3',
    textAlign: 'center',
    letterSpacing: 1.4,
    fontSize: 14,
    fontWeight: '800'
  },
  menuCard: {
    backgroundColor: '#fffdf9',
    borderRadius: 18,
    padding: 14,
    marginBottom: 10,
    borderWidth: 1,
    borderColor: '#eadaca'
  },
  menuCardEdited: {
    borderColor: '#d46a6a',
    backgroundColor: '#fff5f5'
  },
  menuCardLocked: {
    backgroundColor: '#f4f0ea'
  },
  promoLockLabel: {
    marginTop: 4,
    color: '#9a3412',
    fontSize: 12,
    fontWeight: '800'
  },
  promoOpenLabel: {
    marginTop: 4,
    color: '#1f8f73',
    fontSize: 12,
    fontWeight: '800'
  },
  sectionHint: {
    marginTop: 2,
    color: '#8c7d6f',
    fontSize: 12
  },
  quantityButtonLocked: {
    backgroundColor: '#9a3412'
  },
  pinBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(28, 20, 14, 0.62)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24
  },
  pinCard: {
    width: '100%',
    maxWidth: 360,
    backgroundColor: '#fffdf9',
    borderRadius: 20,
    padding: 18,
    gap: 10
  },
  pinTitle: {
    fontSize: 18,
    fontWeight: '800',
    color: '#231a15'
  },
  pinNote: {
    color: '#6f5e4d',
    fontSize: 14
  },
  pinInput: {
    borderWidth: 1,
    borderColor: '#eadaca',
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 22,
    letterSpacing: 6,
    textAlign: 'center',
    color: '#231a15'
  },
  pinError: {
    color: '#b42318',
    fontWeight: '700'
  },
  pinActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8
  },
  menuMeta: {
    marginBottom: 10,
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 10,
    alignItems: 'flex-start'
  },
  menuMetaEdited: {
    marginBottom: 6
  },
  dishName: {
    flex: 1,
    fontSize: 16,
    fontWeight: '700',
    color: '#231a15'
  },
  price: {
    color: '#1f8f73',
    fontWeight: '800',
    fontSize: 14
  },
  changeTag: {
    color: '#b42318',
    fontSize: 12,
    fontWeight: '800',
    marginBottom: 8,
    textTransform: 'uppercase',
    letterSpacing: 0.6
  },
  itemNoteBox: {
    marginTop: 10,
    gap: 6
  },
  itemNoteLabel: {
    color: '#8b5e3c',
    fontSize: 11,
    fontWeight: '800',
    textTransform: 'uppercase',
    letterSpacing: 0.8
  },
  itemNoteInput: {
    borderWidth: 1,
    borderColor: '#e2d4c3',
    borderRadius: 12,
    backgroundColor: '#fffaf4',
    color: '#2f2319',
    paddingHorizontal: 12,
    paddingVertical: 10,
    minHeight: 44,
    fontSize: 14,
    fontWeight: '600'
  },
  weightedPrice: {
    color: '#8b5a2b',
    fontWeight: '800',
    fontSize: 12,
    textAlign: 'right'
  },
  quantityRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 12
  },
  quantityButton: {
    width: 40,
    height: 40,
    borderRadius: 12,
    backgroundColor: '#1f8f73',
    alignItems: 'center',
    justifyContent: 'center'
  },
  quantityButtonText: {
    color: '#fff',
    fontSize: 22,
    fontWeight: '800'
  },
  quantityValue: {
    minWidth: 32,
    textAlign: 'center',
    fontSize: 18,
    fontWeight: '800',
    color: '#231a15'
  },
  quantityValueEdited: {
    color: '#b42318'
  },
  actionCard: {
    backgroundColor: '#fffaf4',
    borderWidth: 1,
    borderColor: '#e8d8c6',
    borderRadius: 20,
    padding: 14,
    marginTop: 6,
    gap: 12
  },
  actionLabel: {
    color: '#8b7a68',
    fontSize: 12,
    textTransform: 'uppercase',
    letterSpacing: 0.8,
    marginBottom: 4
  },
  statusText: {
    fontSize: 15,
    fontWeight: '700',
    color: '#2c221c'
  },
  primaryButton: {
    backgroundColor: '#f08a24',
    borderRadius: 16,
    paddingVertical: 14,
    alignItems: 'center'
  },
  primaryButtonText: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '800'
  },
  scannerOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 999,
    backgroundColor: 'rgba(0,0,0,0.6)',
    justifyContent: 'center',
    alignItems: 'center'
  },
  scannerControls: {
    position: 'absolute',
    bottom: 40,
    left: 0,
    right: 0,
    justifyContent: 'center',
    alignItems: 'center'
  },
  summaryFloat: {
    position: 'absolute',
    right: 12,
    bottom: 18,
    left: 12,
    alignItems: 'flex-end',
    zIndex: 40,
  },
  summaryCard: {
    width: '100%',
    maxWidth: 360,
    maxHeight: Math.min(320, Dimensions.get('window').height * 0.42),
    backgroundColor: '#1f1712',
    borderRadius: 18,
    borderWidth: 1,
    borderColor: 'rgba(248, 217, 184, 0.28)',
    padding: 12,
    shadowColor: '#000',
    shadowOpacity: 0.28,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 8 },
    elevation: 10,
  },
  summaryHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    marginBottom: 8,
  },
  summaryEyebrow: {
    color: '#f8d9b8',
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.8,
    textTransform: 'uppercase',
  },
  summaryTitle: {
    color: '#fff7ef',
    fontSize: 16,
    fontWeight: '800',
    marginTop: 2,
  },
  summaryMeta: {
    color: '#d7c3b1',
    fontSize: 12,
    marginTop: 2,
  },
  summaryMinimizeBtn: {
    backgroundColor: 'rgba(255,247,239,0.12)',
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  summaryMinimizeText: {
    color: '#fff7ef',
    fontSize: 11,
    fontWeight: '700',
  },
  summaryList: {
    maxHeight: 220,
  },
  summaryEmpty: {
    color: '#cbb8a6',
    fontSize: 13,
    paddingVertical: 8,
  },
  summaryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: 'rgba(255,247,239,0.12)',
  },
  summaryRowAdded: {
    backgroundColor: 'rgba(31, 143, 115, 0.18)',
    borderRadius: 8,
    paddingHorizontal: 6,
  },
  summaryRowChanged: {
    backgroundColor: 'rgba(240, 138, 36, 0.16)',
    borderRadius: 8,
    paddingHorizontal: 6,
  },
  summaryRowRemoved: {
    backgroundColor: 'rgba(180, 35, 24, 0.18)',
    borderRadius: 8,
    paddingHorizontal: 6,
  },
  summaryItemName: {
    color: '#fff7ef',
    fontSize: 13,
    fontWeight: '700',
  },
  summaryItemRemoved: {
    textDecorationLine: 'line-through',
    color: '#e7b4ad',
  },
  summaryItemCategory: {
    color: '#b9a594',
    fontSize: 10,
    marginTop: 1,
  },
  summaryQty: {
    color: '#fff7ef',
    fontSize: 15,
    fontWeight: '800',
    minWidth: 42,
    textAlign: 'right',
  },
  summaryDelta: {
    color: '#f8d9b8',
    fontSize: 11,
    fontWeight: '700',
  },
  summaryDock: {
    position: 'absolute',
    right: 10,
    top: '38%',
    width: 58,
    borderRadius: 16,
    backgroundColor: '#1f1712',
    borderWidth: 1,
    borderColor: 'rgba(248, 217, 184, 0.35)',
    paddingVertical: 12,
    paddingHorizontal: 6,
    alignItems: 'center',
    gap: 4,
    zIndex: 40,
    elevation: 10,
  },
  summaryDockTitle: {
    color: '#f8d9b8',
    fontSize: 10,
    fontWeight: '700',
    transform: [{ rotate: '-90deg' }],
    width: 70,
    textAlign: 'center',
    marginVertical: 18,
  },
  summaryDockCount: {
    color: '#fff7ef',
    fontSize: 18,
    fontWeight: '800',
  },
  summaryDockHint: {
    color: '#cbb8a6',
    fontSize: 9,
    fontWeight: '600',
  },
});
