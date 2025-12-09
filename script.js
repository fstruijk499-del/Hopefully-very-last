// ==================== UUID GENERATOR ====================
function generateUUID() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0;
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

// ==================== DATA VERSIONING ====================
const DATA_VERSION = 2;
const STORAGE_KEY = 'albumOfTheDay';
const VERSION_KEY = 'albumOfTheDayVersion';
const DB_NAME = 'AlbumOfTheDayDB';
const DB_VERSION = 1;
const STORE_NAME = 'albums';
const INDEX_DB_THRESHOLD = 50;
const MAX_SAVE_RETRIES = 3;

// ==================== DATA LAYER ABSTRACTION ====================
class DataLayer {
  constructor() {
    this.db = null;
    this.useIndexedDB = false;
    this.albums = [];
    this.initialized = false;
    this.saveRetryCount = 0;
  }

  async init() {
    if (this.initialized) return;
    this._migrateDataVersion();
    const localData = this._loadFromLocalStorage();
    this.albums = localData;
    if (localData.length >= INDEX_DB_THRESHOLD && this._isIndexedDBAvailable()) {
      await this._initIndexedDB();
      if (this.db) {
        await this._migrateToIndexedDB(localData);
        this.useIndexedDB = true;
      }
    }
    this.initialized = true;
    this._scheduleIntegrityCheck();
    return this.albums;
  }

  _migrateDataVersion() {
    try {
      const storedVersion = parseInt(localStorage.getItem(VERSION_KEY) || '1');
      if (storedVersion < DATA_VERSION) {
        const stored = localStorage.getItem(STORAGE_KEY);
        if (stored) {
          let data = JSON.parse(stored);
          if (Array.isArray(data)) {
            data = data.map(album => {
              if (!album.dataVersion) album.dataVersion = DATA_VERSION;
              return album;
            });
            localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
          }
        }
        localStorage.setItem(VERSION_KEY, String(DATA_VERSION));
      }
    } catch (e) { console.error('Data migration failed:', e); }
  }

  _isIndexedDBAvailable() {
    try {
      return 'indexedDB' in window && indexedDB !== null;
    } catch { return false; }
  }

  _loadFromLocalStorage() {
    try {
      const stored = localStorage.getItem(STORAGE_KEY);
      if (stored) {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed)) return this._repairAlbums(parsed);
      }
    } catch (e) { 
      console.error('LocalStorage load failed:', e);
      this._attemptDataRecovery();
    }
    return [];
  }

  _attemptDataRecovery() {
    try {
      const backupKey = STORAGE_KEY + '_backup';
      const backup = localStorage.getItem(backupKey);
      if (backup) {
        const parsed = JSON.parse(backup);
        if (Array.isArray(parsed) && parsed.length > 0) {
          localStorage.setItem(STORAGE_KEY, backup);
          console.log('Data recovered from backup');
          return parsed;
        }
      }
    } catch (e) { console.error('Data recovery failed:', e); }
    return [];
  }

  _saveToLocalStorage(albums) {
    try {
      const backupKey = STORAGE_KEY + '_backup';
      const current = localStorage.getItem(STORAGE_KEY);
      if (current) localStorage.setItem(backupKey, current);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(albums));
      this._cacheForOffline(albums);
      this.saveRetryCount = 0;
      return true;
    } catch (e) {
      if (e.name === 'QuotaExceededError') {
        console.warn('LocalStorage quota exceeded, switching to IndexedDB');
        this._switchToIndexedDB();
      } else if (this.saveRetryCount < MAX_SAVE_RETRIES) {
        this.saveRetryCount++;
        console.log(`Save retry attempt ${this.saveRetryCount}`);
        setTimeout(() => this._saveToLocalStorage(albums), 1000);
      }
      return false;
    }
  }

  async _initIndexedDB() {
    return new Promise((resolve) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onerror = () => { console.error('IndexedDB open failed'); resolve(null); };
      request.onsuccess = (e) => { this.db = e.target.result; resolve(this.db); };
      request.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
          store.createIndex('date', 'date', { unique: false });
          store.createIndex('rating', 'rating', { unique: false });
        }
      };
    });
  }

  async _migrateToIndexedDB(albums) {
    if (!this.db) return;
    const tx = this.db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    for (const album of albums) {
      store.put(album);
    }
    return new Promise((resolve) => {
      tx.oncomplete = resolve;
      tx.onerror = resolve;
    });
  }

  async _switchToIndexedDB() {
    if (!this._isIndexedDBAvailable()) return;
    await this._initIndexedDB();
    if (this.db) {
      await this._migrateToIndexedDB(this.albums);
      this.useIndexedDB = true;
    }
  }

  async _loadFromIndexedDB() {
    if (!this.db) return [];
    return new Promise((resolve) => {
      const tx = this.db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const request = store.getAll();
      request.onsuccess = () => resolve(this._repairAlbums(request.result || []));
      request.onerror = () => resolve([]);
    });
  }

  async _saveToIndexedDB(albums) {
    if (!this.db) return false;
    const tx = this.db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    store.clear();
    for (const album of albums) {
      store.put(album);
    }
    return new Promise((resolve) => {
      tx.oncomplete = () => { 
        this._cacheForOffline(albums); 
        this._saveToLocalStorage(albums);
        resolve(true); 
      };
      tx.onerror = () => {
        if (this.saveRetryCount < MAX_SAVE_RETRIES) {
          this.saveRetryCount++;
          setTimeout(() => this._saveToIndexedDB(albums), 1000);
        }
        resolve(false);
      };
    });
  }

  _repairAlbums(albums) {
    if (!Array.isArray(albums)) return [];
    const repaired = [];
    const seenIds = new Set();
    for (let album of albums) {
      if (!album || typeof album !== 'object') continue;
      if (!album.id || typeof album.id !== 'string' || seenIds.has(album.id)) {
        album.id = generateUUID();
      }
      seenIds.add(album.id);
      album.name = typeof album.name === 'string' ? album.name : 'Unknown Album';
      album.artist = typeof album.artist === 'string' ? album.artist : 'Unknown Artist';
      album.cover = typeof album.cover === 'string' ? album.cover : '';
      album.date = typeof album.date === 'string' && !isNaN(Date.parse(album.date)) ? album.date : new Date().toISOString().split('T')[0];
      album.rating = this._parseRating(album.rating);
      album.notes = typeof album.notes === 'string' ? album.notes : '';
      album.releaseYear = album.releaseYear ? String(album.releaseYear) : '';
      album.spotifyId = typeof album.spotifyId === 'string' ? album.spotifyId : '';
      album.dataVersion = album.dataVersion || DATA_VERSION;
      repaired.push(album);
    }
    return repaired;
  }

  _parseRating(rating) {
    const num = parseFloat(rating);
    if (isNaN(num)) return '5.0';
    return Math.min(10, Math.max(0, num)).toFixed(1);
  }

  _cacheForOffline(albums) {
    if ('caches' in window) {
      caches.open('album-data-v1').then(cache => {
        cache.put('/albums-data.json', new Response(JSON.stringify(albums)));
      }).catch(() => {});
    }
  }

  _scheduleIntegrityCheck() {
    setTimeout(() => this._runIntegrityCheck(), 5000);
    setInterval(() => this._runIntegrityCheck(), 60000);
  }

  async _runIntegrityCheck() {
    const before = JSON.stringify(this.albums);
    this.albums = this._repairAlbums(this.albums);
    const after = JSON.stringify(this.albums);
    if (before !== after) {
      console.log('Data integrity check: repairs applied');
      await this.save();
    }
  }

  async getAll() {
    if (this.useIndexedDB && this.db) {
      this.albums = await this._loadFromIndexedDB();
    }
    return this.albums;
  }

  async save() {
    if (this.useIndexedDB && this.db) {
      return await this._saveToIndexedDB(this.albums);
    }
    const success = this._saveToLocalStorage(this.albums);
    if (this.albums.length >= INDEX_DB_THRESHOLD && !this.useIndexedDB) {
      await this._switchToIndexedDB();
    }
    return success;
  }

  async add(album) {
    album.id = generateUUID();
    album.dataVersion = DATA_VERSION;
    this.albums.push(album);
    return await this.save();
  }

  async update(id, updates) {
    const idx = this.albums.findIndex(a => a.id === id);
    if (idx !== -1) {
      this.albums[idx] = { ...this.albums[idx], ...updates };
      return await this.save();
    }
    return false;
  }

  async delete(id) {
    this.albums = this.albums.filter(a => a.id !== id);
    return await this.save();
  }

  getById(id) {
    return this.albums.find(a => a.id === id);
  }

  exportData() {
    return JSON.stringify({
      version: DATA_VERSION,
      exportDate: new Date().toISOString(),
      albums: this.albums
    }, null, 2);
  }

  async importData(jsonString, mode = 'merge') {
    try {
      const data = JSON.parse(jsonString);
      let importedAlbums = [];
      if (Array.isArray(data)) {
        importedAlbums = data;
      } else if (data.albums && Array.isArray(data.albums)) {
        importedAlbums = data.albums;
      } else {
        throw new Error('Invalid data format');
      }
      importedAlbums = this._repairAlbums(importedAlbums);
      if (importedAlbums.length === 0) {
        throw new Error('No valid albums found in import file');
      }
      if (mode === 'replace') {
        this.albums = importedAlbums;
      } else {
        const existingIds = new Set(this.albums.map(a => a.id));
        const existingSpotifyIds = new Set(this.albums.filter(a => a.spotifyId).map(a => a.spotifyId));
        for (const album of importedAlbums) {
          if (existingIds.has(album.id)) {
            const idx = this.albums.findIndex(a => a.id === album.id);
            this.albums[idx] = album;
          } else if (album.spotifyId && existingSpotifyIds.has(album.spotifyId)) {
            const idx = this.albums.findIndex(a => a.spotifyId === album.spotifyId);
            album.id = this.albums[idx].id;
            this.albums[idx] = album;
          } else {
            album.id = generateUUID();
            this.albums.push(album);
          }
        }
      }
      await this.save();
      return { success: true, count: importedAlbums.length };
    } catch (e) {
      console.error('Import failed:', e);
      return { success: false, error: e.message };
    }
  }
}

const dataLayer = new DataLayer();

// ==================== SPOTIFY INTEGRATION ====================
async function fetchSpotifyData(url) {
  const albumIdMatch = url.match(/album[\/:]([a-zA-Z0-9]+)/);
  if (!albumIdMatch) throw new Error('Invalid Spotify URL');
  const albumId = albumIdMatch[1];
  const cleanUrl = `https://open.spotify.com/album/${albumId}`;
  const oembedUrl = `https://open.spotify.com/oembed?url=${encodeURIComponent(cleanUrl)}`;
  const response = await fetch(oembedUrl);
  if (!response.ok) throw new Error('Failed to fetch album data');
  const data = await response.json();
  const albumName = data.title || '';
  const cover = data.thumbnail_url || '';
  let artistName = '';
  let releaseYear = '';
  const proxies = [
    `https://api.allorigins.win/raw?url=${encodeURIComponent(cleanUrl)}`,
    `https://corsproxy.io/?${encodeURIComponent(cleanUrl)}`,
    `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(cleanUrl)}`
  ];
  for (const proxyUrl of proxies) {
    if (artistName && releaseYear) break;
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000);
      const pageResponse = await fetch(proxyUrl, { signal: controller.signal });
      clearTimeout(timeoutId);
      if (pageResponse.ok) {
        const html = await pageResponse.text();
        if (!artistName) {
          const artistMatch = html.match(/"artists":\s*\[\s*\{\s*[^}]*"name"\s*:\s*"([^"]+)"/) ||
                              html.match(/<a[^>]*href="\/artist\/[^"]*"[^>]*>([^<]+)<\/a>/) ||
                              html.match(/"artist":\s*\{\s*[^}]*"name"\s*:\s*"([^"]+)"/) ||
                              html.match(/by\s+<[^>]+>([^<]+)</) ||
                              html.match(/"creator":\s*\{\s*[^}]*"name"\s*:\s*"([^"]+)"/);
          if (artistMatch) artistName = artistMatch[1].replace(/\\u[\dA-Fa-f]{4}/g, m => String.fromCharCode(parseInt(m.slice(2), 16)));
        }
        if (!releaseYear) {
          const yearMatch = html.match(/"releaseDate":"(\d{4})/) || 
                            html.match(/release_date.*?(\d{4})/) ||
                            html.match(/"datePublished":\s*"(\d{4})/) ||
                            html.match(/Released:.*?(\d{4})/);
          if (yearMatch) releaseYear = yearMatch[1];
        }
      }
    } catch (e) {
      console.log('Proxy failed, trying next...');
    }
  }
  return { albumName, artistName: artistName || 'Unknown Artist', cover, spotifyId: albumId, releaseYear };
}

// ==================== FALLBACK IMAGE ====================
const fallbackSvg = 'icon-180.png';

// ==================== UI ELEMENTS ====================
const $ = id => document.getElementById(id);
const addBtn = $('add-btn');
const modal = $('modal');
const modalTitle = $('modal-title');
const saveBtn = $('save-btn');
const cancelBtn = $('cancel-btn');
const albumContainer = $('album-container');
const navTabs = $('nav-tabs');
const searchInput = $('search-input');
const clearSearchBtn = $('clear-search-btn');
const sortSelect = $('sort-select');
const loadingIndicator = $('loading-indicator');
const filterToggleBtn = $('filter-toggle-btn');
const filterPanel = $('filter-panel');
const ratingMinInput = $('rating-min');
const ratingMaxInput = $('rating-max');
const releaseYearMinInput = $('release-year-min');
const releaseYearMaxInput = $('release-year-max');
const dateMinInput = $('date-min');
const dateMaxInput = $('date-max');
const applyFiltersBtn = $('apply-filters-btn');
const clearFiltersBtn = $('clear-filters-btn');
const spotifyLinkInput = $('spotify-link');
const fetchSpotifyBtn = $('fetch-spotify-btn');
const spotifyStatus = $('spotify-status');
const albumNameInput = $('album-name');
const artistNameInput = $('artist-name');
const albumCoverInput = $('album-cover');
const releaseYearInput = $('release-year');
const listenDateInput = $('listen-date');
const albumRatingInput = $('album-rating');
const ratingDisplay = $('rating-display');
const albumNotesInput = $('album-notes');
const detailModal = $('detail-modal');
const closeDetailBtn = $('close-detail');
const editBtn = $('edit-btn');
const deleteBtn = $('delete-btn');
const detailCover = $('detail-cover');
const detailAlbum = $('detail-album');
const detailArtist = $('detail-artist');
const detailDate = $('detail-date');
const detailRating = $('detail-rating');
const detailNotesText = $('detail-notes-text');
const detailNotesContainer = $('detail-notes-container');
const readMoreBtn = $('read-more-btn');
const statsModal = $('stats-modal');
const closeStatsBtn = $('close-stats');
const statsTitle = $('stats-title');
const statsBody = $('stats-body');
const dataMenuBtn = $('data-menu-btn');
const dataDropdown = $('data-dropdown');
const exportBtn = $('export-btn');
const importBtn = $('import-btn');
const importFileInput = $('import-file');

let editingId = null;
let currentViewingId = null;
let activeTab = 'all';
let modalLock = false;

// ==================== VIRTUALIZATION & PAGINATION ====================
const BATCH_SIZE = 20;
const SCROLL_THRESHOLD = 400;
let displayedCount = 0;
let filteredAlbumsCache = [];
let isLoading = false;
let allLoaded = false;
let cardPool = [];
let scrollPositions = {};

// ==================== FILTERS STATE ====================
let activeFilters = {
  ratingMin: null, ratingMax: null,
  releaseYearMin: null, releaseYearMax: null,
  dateMin: null, dateMax: null
};

// ==================== UTILITIES ====================
const formatDate = dateStr => {
  const d = new Date(dateStr);
  return `${d.getDate()} ${d.toLocaleDateString('en-US', { month: 'long' })} ${d.getFullYear()}`;
};

const formatDateShort = dateStr => {
  const d = new Date(dateStr);
  return `${d.getDate()} ${d.toLocaleDateString('en-US', { month: 'long' })}`;
};

const formatDateWithYear = formatDate;
const getYear = dateStr => new Date(dateStr).getFullYear();
const getYears = () => [...new Set(dataLayer.albums.map(a => getYear(a.date)))].sort((a, b) => b - a);
const formatRating = r => parseFloat(r) === 10.0 ? '10' : r;

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

function highlightText(text, term) {
  if (!term) return escapeHtml(text);
  const escaped = escapeHtml(text);
  const regex = new RegExp(`(${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi');
  return escaped.replace(regex, '<span class="highlight">$1</span>');
}

function filterAlbums(list, searchTerm) {
  let result = list;
  if (searchTerm) {
    const term = searchTerm.toLowerCase();
    result = result.filter(a =>
      a.name.toLowerCase().includes(term) ||
      a.artist.toLowerCase().includes(term) ||
      a.date.includes(term)
    );
  }
  const f = activeFilters;
  if (f.ratingMin !== null) result = result.filter(a => parseFloat(a.rating) >= f.ratingMin);
  if (f.ratingMax !== null) result = result.filter(a => parseFloat(a.rating) <= f.ratingMax);
  if (f.releaseYearMin !== null) result = result.filter(a => a.releaseYear && parseInt(a.releaseYear) >= f.releaseYearMin);
  if (f.releaseYearMax !== null) result = result.filter(a => a.releaseYear && parseInt(a.releaseYear) <= f.releaseYearMax);
  if (f.dateMin !== null) result = result.filter(a => new Date(a.date) >= new Date(f.dateMin));
  if (f.dateMax !== null) result = result.filter(a => new Date(a.date) <= new Date(f.dateMax));
  return result;
}

function sortAlbums(list, mode) {
  const sorted = [...list];
  switch (mode) {
    case 'date-asc': sorted.sort((a, b) => new Date(a.date) - new Date(b.date)); break;
    case 'date-desc': sorted.sort((a, b) => new Date(b.date) - new Date(a.date)); break;
    case 'rating-desc': sorted.sort((a, b) => parseFloat(b.rating) - parseFloat(a.rating)); break;
    case 'rating-asc': sorted.sort((a, b) => parseFloat(a.rating) - parseFloat(b.rating)); break;
  }
  return sorted;
}

// ==================== LAZY LOADING IMAGES ====================
const imageObserver = 'IntersectionObserver' in window ? new IntersectionObserver((entries) => {
  entries.forEach(entry => {
    if (entry.isIntersecting) {
      const img = entry.target;
      const src = img.dataset.src;
      if (src) {
        img.src = src;
        img.classList.add('loading');
        img.onload = () => img.classList.remove('loading');
        img.onerror = () => { img.src = fallbackSvg; img.classList.remove('loading'); };
        delete img.dataset.src;
      }
      imageObserver.unobserve(img);
    }
  });
}, { rootMargin: '200px' }) : null;

// ==================== SCROLL HANDLING ====================
let ticking = false;

function handleScroll() {
  if (!ticking && !allLoaded && !isLoading) {
    ticking = true;
    requestAnimationFrame(() => {
      checkLoadMore();
      ticking = false;
    });
  }
}

function checkLoadMore() {
  const scrollBottom = window.innerHeight + window.scrollY;
  const docHeight = document.documentElement.scrollHeight;
  if (docHeight - scrollBottom < SCROLL_THRESHOLD && !isLoading && !allLoaded) {
    loadMoreAlbums();
  }
}

window.addEventListener('scroll', handleScroll, { passive: true });

// ==================== NAV TABS ====================
function renderNavTabs() {
  const years = getYears();
  navTabs.innerHTML = `<button class="nav-tab ${activeTab === 'all' ? 'active' : ''}" data-tab="all">All Albums</button>` +
    years.map(y => `<button class="nav-tab ${activeTab === String(y) ? 'active' : ''}" data-tab="${y}">${y}</button>`).join('');
  navTabs.querySelectorAll('.nav-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      scrollPositions[activeTab] = window.scrollY;
      activeTab = tab.dataset.tab;
      sortSelect.value = activeTab === 'all' ? 'date-desc' : 'date-asc';
      searchInput.value = '';
      clearSearchBtn.classList.add('hidden');
      resetAndRender();
      const savedPos = scrollPositions[activeTab] || 0;
      requestAnimationFrame(() => window.scrollTo(0, savedPos));
    });
  });
  const activeTabEl = navTabs.querySelector('.nav-tab.active');
  if (activeTabEl) activeTabEl.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
}

navTabs.addEventListener('wheel', e => {
  if (e.deltaY !== 0) {
    e.preventDefault();
    navTabs.scrollLeft += e.deltaY;
  }
}, { passive: false });

// ==================== CARD POOLING ====================
function getCardFromPool() {
  return cardPool.pop() || document.createElement('div');
}

function returnCardToPool(card) {
  card.className = '';
  card.innerHTML = '';
  card.onclick = null;
  if (cardPool.length < 50) cardPool.push(card);
}

// ==================== CREATE ALBUM CARD ====================
function createAlbumCard(album, showYear, searchTerm, delay = 0) {
  const card = getCardFromPool();
  card.className = 'album-card';
  card.dataset.id = album.id;
  card.style.animationDelay = `${delay * 50}ms`;
  const dateDisplay = showYear ? formatDateWithYear(album.date) : formatDateShort(album.date);
  const nameHtml = highlightText(album.name, searchTerm);
  const artistHtml = highlightText(album.artist, searchTerm);
  const coverSrc = album.cover || fallbackSvg;
  card.innerHTML = `
    <img class="album-cover" data-src="${coverSrc}" src="${fallbackSvg}" alt="${escapeHtml(album.name)}" loading="lazy" />
    <div class="album-info">
      <span class="album-date">${dateDisplay}</span>
      <div class="album-name">${nameHtml}</div>
      <div class="album-artist">${artistHtml}</div>
      <div class="album-meta">
        <span class="album-rating">${formatRating(album.rating)}</span>
      </div>
    </div>
  `;
  const img = card.querySelector('.album-cover');
  if (imageObserver) imageObserver.observe(img);
  else {
    img.src = coverSrc;
    img.onerror = () => img.src = fallbackSvg;
  }
  card.onclick = () => openDetailModal(album.id);
  return card;
}

// ==================== RENDER ALBUMS ====================
function resetAndRender() {
  displayedCount = 0;
  allLoaded = false;
  isLoading = false;
  renderAlbums();
}

function renderAlbums() {
  const searchTerm = searchInput.value.trim();
  if (dataLayer.albums.length === 0) {
    albumContainer.innerHTML = `
      <div class="empty-state">
        <h2>No albums yet</h2>
        <p>Start logging your music journey by adding your first album.</p>
        <button id="empty-add-btn" class="btn-primary" style="padding: 14px 30px;">+ Add Your First Album</button>
      </div>
    `;
    $('empty-add-btn')?.addEventListener('click', openAddModal);
    return;
  }
  let baseAlbums = activeTab === 'all' ? dataLayer.albums : dataLayer.albums.filter(a => getYear(a.date) === parseInt(activeTab));
  let filtered = filterAlbums(baseAlbums, searchTerm);
  filtered = sortAlbums(filtered, sortSelect.value);
  filteredAlbumsCache = filtered;
  if (filtered.length === 0) {
    albumContainer.innerHTML = `
      <div class="no-results">
        <h3>No albums found</h3>
        <p>Try a different search term or adjust filters</p>
      </div>
    `;
    return;
  }
  const title = activeTab === 'all' ? 'All Albums' : activeTab;
  albumContainer.innerHTML = `
    <div class="view-header">
      <div class="view-header-left">
        <h2 class="view-title">${title}</h2>
      </div>
      <button class="stats-btn" data-year="${activeTab}">Statistics</button>
    </div>
    <div class="albums-grid" id="albums-grid"></div>
  `;
  displayedCount = 0;
  allLoaded = false;
  loadMoreAlbums();
  attachStatsListeners();
}

function loadMoreAlbums() {
  if (isLoading || allLoaded) return;
  isLoading = true;
  loadingIndicator.classList.remove('hidden');
  requestAnimationFrame(() => {
    const grid = $('albums-grid');
    if (!grid) { isLoading = false; loadingIndicator.classList.add('hidden'); return; }
    const searchTerm = searchInput.value.trim();
    const showYear = activeTab === 'all';
    const start = displayedCount;
    const end = Math.min(start + BATCH_SIZE, filteredAlbumsCache.length);
    const fragment = document.createDocumentFragment();
    for (let i = start; i < end; i++) {
      fragment.appendChild(createAlbumCard(filteredAlbumsCache[i], showYear, searchTerm, i - start));
    }
    grid.appendChild(fragment);
    displayedCount = end;
    allLoaded = displayedCount >= filteredAlbumsCache.length;
    isLoading = false;
    loadingIndicator.classList.add('hidden');
  });
}

function attachStatsListeners() {
  albumContainer.querySelectorAll('.stats-btn').forEach(btn => {
    btn.addEventListener('click', () => openStatsModal(btn.dataset.year));
  });
}

// ==================== SEARCH ====================
searchInput.addEventListener('input', () => {
  clearSearchBtn.classList.toggle('hidden', !searchInput.value);
  clearTimeout(searchInput._timeout);
  searchInput._timeout = setTimeout(resetAndRender, 150);
});

clearSearchBtn.addEventListener('click', () => {
  searchInput.value = '';
  clearSearchBtn.classList.add('hidden');
  resetAndRender();
});

// ==================== SORT ====================
sortSelect.addEventListener('change', () => {
  const scrollPos = window.scrollY;
  filteredAlbumsCache = sortAlbums(filteredAlbumsCache, sortSelect.value);
  displayedCount = 0;
  allLoaded = false;
  const grid = $('albums-grid');
  if (grid) {
    grid.innerHTML = '';
    loadMoreAlbums();
  }
  requestAnimationFrame(() => window.scrollTo(0, scrollPos));
});

// ==================== FILTERS ====================
filterToggleBtn.addEventListener('click', () => {
  filterPanel.classList.toggle('hidden');
  filterToggleBtn.classList.toggle('active');
});

applyFiltersBtn.addEventListener('click', () => {
  activeFilters = {
    ratingMin: ratingMinInput.value ? parseFloat(ratingMinInput.value) : null,
    ratingMax: ratingMaxInput.value ? parseFloat(ratingMaxInput.value) : null,
    releaseYearMin: releaseYearMinInput.value ? parseInt(releaseYearMinInput.value) : null,
    releaseYearMax: releaseYearMaxInput.value ? parseInt(releaseYearMaxInput.value) : null,
    dateMin: dateMinInput.value || null,
    dateMax: dateMaxInput.value || null
  };
  resetAndRender();
});

clearFiltersBtn.addEventListener('click', () => {
  ratingMinInput.value = ratingMaxInput.value = '';
  releaseYearMinInput.value = releaseYearMaxInput.value = '';
  dateMinInput.value = dateMaxInput.value = '';
  activeFilters = { ratingMin: null, ratingMax: null, releaseYearMin: null, releaseYearMax: null, dateMin: null, dateMax: null };
  resetAndRender();
});

// ==================== SAFE MODAL HANDLING ====================
function showModal(m) {
  if (modalLock) return;
  modalLock = true;
  try {
    closeAllModals();
    m.classList.remove('hidden');
    requestAnimationFrame(() => {
      m.classList.add('visible');
      modalLock = false;
    });
  } catch (e) {
    console.error('Error showing modal:', e);
    modalLock = false;
    forceCloseAllModals();
  }
}

function hideModal(m) {
  if (modalLock) return;
  modalLock = true;
  try {
    m.classList.remove('visible');
    setTimeout(() => {
      m.classList.add('hidden');
      modalLock = false;
    }, 300);
  } catch (e) {
    console.error('Error hiding modal:', e);
    modalLock = false;
    m.classList.add('hidden');
    m.classList.remove('visible');
  }
}

function closeAllModals() {
  [modal, detailModal, statsModal].forEach(m => {
    if (m && m.classList.contains('visible')) {
      m.classList.remove('visible');
      m.classList.add('hidden');
    }
  });
}

function forceCloseAllModals() {
  modalLock = false;
  [modal, detailModal, statsModal].forEach(m => {
    if (m) {
      m.classList.remove('visible');
      m.classList.add('hidden');
    }
  });
  dataDropdown.classList.add('hidden');
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    forceCloseAllModals();
  }
});

function openAddModal() {
  editingId = null;
  modalTitle.textContent = 'Add Album';
  spotifyLinkInput.value = '';
  spotifyStatus.textContent = '';
  spotifyStatus.className = 'spotify-status';
  albumNameInput.value = artistNameInput.value = albumCoverInput.value = releaseYearInput.value = albumNotesInput.value = '';
  listenDateInput.value = new Date().toISOString().split('T')[0];
  albumRatingInput.value = 50;
  ratingDisplay.textContent = '5.0';
  showModal(modal);
}

function openEditModal(album) {
  editingId = album.id;
  modalTitle.textContent = 'Edit Album';
  spotifyLinkInput.value = album.spotifyId ? `https://open.spotify.com/album/${album.spotifyId}` : '';
  spotifyStatus.textContent = '';
  spotifyStatus.className = 'spotify-status';
  albumNameInput.value = album.name;
  artistNameInput.value = album.artist;
  albumCoverInput.value = album.cover;
  releaseYearInput.value = album.releaseYear || '';
  listenDateInput.value = album.date;
  albumRatingInput.value = parseFloat(album.rating) * 10;
  ratingDisplay.textContent = album.rating;
  albumNotesInput.value = album.notes;
  hideModal(detailModal);
  setTimeout(() => showModal(modal), 350);
}

function closeModal() { hideModal(modal); editingId = null; }

function openDetailModal(id) {
  const album = dataLayer.getById(id);
  if (!album) return;
  currentViewingId = id;
  detailCover.src = album.cover || fallbackSvg;
  detailCover.onerror = () => detailCover.src = fallbackSvg;
  detailAlbum.textContent = album.name;
  detailArtist.textContent = album.artist;
  detailDate.textContent = formatDate(album.date);
  detailRating.textContent = formatRating(album.rating) + '/10';
  let notes = album.releaseYear ? `Released: ${album.releaseYear}\n\n` : '';
  notes += album.notes || '';
  detailNotesText.textContent = notes || 'No additional information.';
  setupReadMore();
  showModal(detailModal);
}

function setupReadMore() {
  const container = detailNotesContainer;
  const text = detailNotesText;
  const btn = readMoreBtn;
  container.classList.remove('collapsed');
  btn.classList.add('hidden');
  btn.textContent = 'Read more';
  requestAnimationFrame(() => {
    if (text.scrollHeight > 150) {
      container.classList.add('collapsed');
      btn.classList.remove('hidden');
      btn.onclick = () => {
        if (container.classList.contains('collapsed')) {
          container.classList.remove('collapsed');
          btn.textContent = 'Read less';
        } else {
          container.classList.add('collapsed');
          btn.textContent = 'Read more';
        }
      };
    }
  });
}

function closeDetailModal() { hideModal(detailModal); currentViewingId = null; }

// ==================== SPOTIFY FETCH ====================
fetchSpotifyBtn.addEventListener('click', async () => {
  const url = spotifyLinkInput.value.trim();
  if (!url) {
    spotifyStatus.textContent = 'Please enter a Spotify URL';
    spotifyStatus.className = 'spotify-status error';
    return;
  }
  spotifyStatus.textContent = 'Fetching album info...';
  spotifyStatus.className = 'spotify-status loading';
  fetchSpotifyBtn.disabled = true;
  try {
    const data = await fetchSpotifyData(url);
    albumNameInput.value = data.albumName;
    artistNameInput.value = data.artistName;
    albumCoverInput.value = data.cover;
    if (data.releaseYear) releaseYearInput.value = data.releaseYear;
    spotifyStatus.textContent = 'Album info loaded!' + (data.releaseYear ? '' : ' (Year not found)');
    spotifyStatus.className = 'spotify-status success';
  } catch (e) {
    spotifyStatus.textContent = e.message || 'Failed to fetch album data';
    spotifyStatus.className = 'spotify-status error';
  }
  fetchSpotifyBtn.disabled = false;
});

spotifyLinkInput.addEventListener('paste', (e) => {
  setTimeout(() => {
    const url = spotifyLinkInput.value.trim();
    if (url && url.includes('spotify.com/album')) {
      fetchSpotifyBtn.click();
    }
  }, 100);
});

// ==================== STATS ====================
function getMostCommonReleaseYear(list) {
  const counts = {};
  list.forEach(a => { if (a.releaseYear) counts[a.releaseYear] = (counts[a.releaseYear] || 0) + 1; });
  let max = { year: null, count: 0 };
  for (const [y, c] of Object.entries(counts)) if (c > max.count) max = { year: y, count: c };
  return max;
}

function openStatsModal(yearStr) {
  const isAll = yearStr === 'all';
  const list = isAll ? dataLayer.albums : dataLayer.albums.filter(a => getYear(a.date) === parseInt(yearStr));
  statsTitle.textContent = isAll ? 'All Albums Statistics' : `${yearStr} Statistics`;
  if (list.length === 0) {
    statsBody.innerHTML = `<p>No albums logged${isAll ? ' yet' : ` for ${yearStr}`}.</p>`;
  } else {
    const avg = (list.reduce((s, a) => s + parseFloat(a.rating), 0) / list.length).toFixed(1);
    const common = getMostCommonReleaseYear(list);
    const commonDisplay = common.year ? `${common.year} (${common.count})` : 'N/A';
    let extraStats = '';
    if (isAll && list.length > 0) {
      const yearData = {};
      list.forEach(a => {
        const y = getYear(a.date);
        if (!yearData[y]) yearData[y] = { total: 0, count: 0 };
        yearData[y].total += parseFloat(a.rating);
        yearData[y].count++;
      });
      const yearAvgs = Object.entries(yearData).map(([y, d]) => ({ year: y, avg: d.total / d.count })).sort((a, b) => b.avg - a.avg);
      if (yearAvgs.length > 0) {
        extraStats = `
          <div class="stat-card"><div class="stat-label">Best Year</div><div class="stat-value">${yearAvgs[0].year} (${yearAvgs[0].avg.toFixed(1)})</div></div>
          <div class="stat-card"><div class="stat-label">Worst Year</div><div class="stat-value">${yearAvgs[yearAvgs.length - 1].year} (${yearAvgs[yearAvgs.length - 1].avg.toFixed(1)})</div></div>
        `;
      }
    }
    statsBody.innerHTML = `
      <div class="stats-grid">
        <div class="stat-card"><div class="stat-label">Average Rating</div><div class="stat-value">${avg}</div></div>
        <div class="stat-card"><div class="stat-label">Total Albums Logged</div><div class="stat-value">${list.length}</div></div>
        <div class="stat-card"><div class="stat-label">Most Common Release Year</div><div class="stat-value">${commonDisplay}</div></div>
        ${extraStats}
      </div>
    `;
  }
  showModal(statsModal);
}

function closeStatsModal() { hideModal(statsModal); }

// ==================== SAVE / DELETE ====================
async function saveAlbum() {
  const name = albumNameInput.value.trim();
  const artist = artistNameInput.value.trim();
  const cover = albumCoverInput.value.trim();
  const releaseYear = releaseYearInput.value.trim();
  const date = listenDateInput.value;
  const rating = (albumRatingInput.value / 10).toFixed(1);
  const notes = albumNotesInput.value.trim();
  const spotifyUrl = spotifyLinkInput.value.trim();
  let spotifyId = '';
  const spotifyMatch = spotifyUrl.match(/album[\/:]([a-zA-Z0-9]+)/);
  if (spotifyMatch) spotifyId = spotifyMatch[1];
  if (!name || !artist || !date) {
    alert('Please fill in album name, artist name, and date.');
    return;
  }
  try {
    if (editingId) {
      await dataLayer.update(editingId, { name, artist, cover, releaseYear, date, rating, notes, spotifyId });
    } else {
      await dataLayer.add({ name, artist, cover, releaseYear, date, rating, notes, spotifyId });
    }
    renderNavTabs();
    resetAndRender();
    closeModal();
  } catch (e) {
    console.error('Save failed:', e);
    alert('Failed to save album. Please try again.');
  }
}

async function deleteAlbum() {
  if (!currentViewingId) return;
  if (confirm('Delete this album?')) {
    try {
      await dataLayer.delete(currentViewingId);
      renderNavTabs();
      resetAndRender();
      closeDetailModal();
    } catch (e) {
      console.error('Delete failed:', e);
      alert('Failed to delete album. Please try again.');
    }
  }
}

// ==================== EXPORT / IMPORT ====================
dataMenuBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  dataDropdown.classList.toggle('hidden');
});

document.addEventListener('click', (e) => {
  if (!dataDropdown.contains(e.target) && e.target !== dataMenuBtn) {
    dataDropdown.classList.add('hidden');
  }
});

exportBtn.addEventListener('click', () => {
  const data = dataLayer.exportData();
  const blob = new Blob([data], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `album-of-the-day-backup-${new Date().toISOString().split('T')[0]}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  dataDropdown.classList.add('hidden');
});

importBtn.addEventListener('click', () => {
  importFileInput.click();
  dataDropdown.classList.add('hidden');
});

importFileInput.addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async (event) => {
    try {
      const mode = confirm('Click OK to merge with existing albums, or Cancel to replace all albums.') ? 'merge' : 'replace';
      const result = await dataLayer.importData(event.target.result, mode);
      if (result.success) {
        alert(`Successfully imported ${result.count} albums!`);
        renderNavTabs();
        resetAndRender();
      } else {
        alert(`Import failed: ${result.error}`);
      }
    } catch (err) {
      alert('Invalid JSON file. Please check the file format.');
    }
    importFileInput.value = '';
  };
  reader.onerror = () => {
    alert('Failed to read file.');
    importFileInput.value = '';
  };
  reader.readAsText(file);
});

// ==================== EVENT LISTENERS ====================
albumRatingInput.addEventListener('input', () => {
  ratingDisplay.textContent = (albumRatingInput.value / 10).toFixed(1);
});

addBtn.addEventListener('click', openAddModal);
cancelBtn.addEventListener('click', closeModal);
saveBtn.addEventListener('click', saveAlbum);
modal.querySelector('.modal-overlay').addEventListener('click', closeModal);
closeDetailBtn.addEventListener('click', closeDetailModal);
detailModal.querySelector('.modal-overlay').addEventListener('click', closeDetailModal);
editBtn.addEventListener('click', () => { const a = dataLayer.getById(currentViewingId); if (a) openEditModal(a); });
deleteBtn.addEventListener('click', deleteAlbum);
closeStatsBtn.addEventListener('click', closeStatsModal);
statsModal.querySelector('.modal-overlay').addEventListener('click', closeStatsModal);

// ==================== GLOBAL ERROR HANDLING ====================
window.addEventListener('error', (e) => {
  console.error('Global error:', e.error);
  forceCloseAllModals();
});

window.addEventListener('unhandledrejection', (e) => {
  console.error('Unhandled rejection:', e.reason);
});

// ==================== INITIALIZE ====================
async function init() {
  try {
    await dataLayer.init();
    sortSelect.value = 'date-desc';
    renderNavTabs();
    renderAlbums();
  } catch (e) {
    console.error('Init failed:', e);
    albumContainer.innerHTML = `
      <div class="empty-state">
        <h2>Something went wrong</h2>
        <p>Please refresh the page to try again.</p>
      </div>
    `;
  }
}

init();
