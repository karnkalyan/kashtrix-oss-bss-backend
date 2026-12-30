const axios = require('axios');
const { PrismaClient } = require('@prisma/client');
const { SERVICE_CODES } = require('../lib/serviceConstants');
const { formatRadiusExpiration } = require('../utils/radiusExpiration');
const prisma = new PrismaClient();
const expirationSyncs = new Map();

class RadiusClient {
  #config;
  #token = null;
  #tokenExpiry = null;
  #api;
  #ispId;

  constructor(config) {
    this.#config = config;
    this.#ispId = config.ispId;
    this.#api = axios.create({
      baseURL: config.baseUrl,
      headers: { 'Content-Type': 'application/json' },
      timeout: 15000
    });
  }

  /**
   * Factory method to create RadiusClient using service code
   */
  static async create(ispId) {
    if (!ispId) {
      throw new Error('ISP ID is required to create a Radius client.');
    }

    const radiusService = await prisma.iSPService.findFirst({
      where: {
        ispId: ispId,
        service: { code: SERVICE_CODES.RADIUS },
        isActive: true,
        isEnabled: true,
        isDeleted: false
      },
      include: {
        service: true,
        credentials: {
          where: { isActive: true, isDeleted: false },
          orderBy: { createdAt: 'desc' }
        }
      }
    });

    if (!radiusService) {
      throw new Error(`FreeRadius service is not configured or enabled for ISP ID: ${ispId}`);
    }

    // Map credentials to key-value object
    const credentials = {};
    radiusService.credentials.forEach(cred => {
      credentials[cred.key] = cred.value;
    });

    const username = credentials.username;
    const password = credentials.password;
    const baseUrl = radiusService.baseUrl;

    if (!username || !password) {
      throw new Error(`Missing credentials for Radius service. Required: username, password`);
    }

    if (!baseUrl) {
      throw new Error('Base URL is required for Radius service');
    }

    console.log(`[RADIUS] Creating client for baseUrl: ${baseUrl}, username: ${username}`);

    return new RadiusClient({
      baseUrl: baseUrl,
      username: username,
      password: password,
      apiVersion: radiusService.apiVersion || 'v1',
      config: radiusService.config || {},
      ispId: ispId
    });
  }

  // Helper method to get service status
  static async getServiceStatus(ispId) {
    try {
      const service = await prisma.iSPService.findFirst({
        where: {
          ispId: ispId,
          service: { code: SERVICE_CODES.RADIUS },
          isDeleted: false
        },
        include: {
          service: true,
          credentials: {
            where: { isActive: true, isDeleted: false }
          }
        }
      });

      if (!service) {
        return {
          enabled: false,
          configured: false,
          message: 'Service not configured'
        };
      }

      const hasCredentials = service.credentials.length > 0;
      const hasValidCredentials = service.credentials.some(c =>
        c.key === 'username' && c.value
      ) && service.credentials.some(c =>
        c.key === 'password' && c.value
      );

      // Try to connect to test if service is actually working
      let connectionTest = false;
      let connectionError = null;
      let connectionDetails = null;

      if (hasValidCredentials && service.baseUrl) {
        try {
          const client = await RadiusClient.create(ispId);
          const testResult = await client.testConnection();
          connectionTest = testResult.connected;
          connectionError = testResult.message;
          connectionDetails = testResult.data;
        } catch (error) {
          connectionTest = false;
          connectionError = error.message;
        }
      }

      return {
        enabled: service.isActive && service.isEnabled,
        configured: !!service.baseUrl && hasValidCredentials,
        isActive: service.isActive,
        isEnabled: service.isEnabled,
        baseUrl: service.baseUrl,
        hasCredentials,
        hasValidCredentials,
        connectionTest,
        connectionError,
        connectionDetails,
        serviceName: service.service.name,
        lastUpdated: service.updatedAt
      };
    } catch (error) {
      console.error('Error getting Radius service status:', error);
      return {
        enabled: false,
        configured: false,
        error: error.message
      };
    }
  }
















  // --- Authentication Methods ---
  async #login() {
    try {
      console.log(`[RADIUS] Logging in to ${this.#config.baseUrl}/login`);

      const response = await this.#api.post('/login', {
        username: this.#config.username,
        password: this.#config.password
      });

      if (response.data && response.data.token) {
        this.#token = response.data.token;
        // Token expires in 1 hour (3600 seconds)
        this.#tokenExpiry = Date.now() + 3600000;
        console.log('[RADIUS] Login successful, token received');
        return this.#token;
      } else {
        throw new Error('No token received in login response');
      }
    } catch (error) {
      console.error('[RADIUS] Login error:', {
        status: error.response?.status,
        data: error.response?.data,
        message: error.message
      });
      throw new Error(`Login failed: ${error.response?.data?.message || error.message}`);
    }
  }

  async #getToken() {
    const now = Date.now();
    const bufferMs = 5 * 60 * 1000; // 5 minutes buffer

    if (!this.#token || !this.#tokenExpiry || now >= (this.#tokenExpiry - bufferMs)) {
      await this.#login();
    }
    return this.#token;
  }

  async #apiRequest(method, endpoint, data = undefined, retry = true, requestOptions = {}) {
    try {
      const token = await this.#getToken();

      const config = {
        method: method.toLowerCase(),
        url: endpoint.startsWith('/') ? endpoint : `/${endpoint}`,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        timeout: Number(requestOptions?.timeout) || 10000
      };

      if (method.toLowerCase() === 'get') {
        config.params = data && typeof data === 'object' ? { ...data } : {};
        if (this.#ispId && config.params.ispid === undefined) {
          config.params.ispid = this.#ispId;
        }
      }

      if (['post', 'put', 'patch'].includes(method.toLowerCase())) {
        if (data && typeof data === 'object') {
          config.data = { ...data };
          if (this.#ispId && config.data.ispid === undefined) {
            config.data.ispid = this.#ispId;
          }
        } else {
          config.data = data;
        }
      }

      const response = await this.#api.request(config);
      return response.data;

    } catch (error) {
      if (!requestOptions?.silent) {
        console.error(`[RADIUS API ERROR] ${method} ${endpoint}:`, {
        status: error.response?.status,
        data: error.response?.data,
        message: error.message
        });
      }

      if (error.response?.status === 401 && retry) {
        console.log('[RADIUS] Token expired, re-authenticating...');
        this.#token = null;
        this.#tokenExpiry = null;
        return this.#apiRequest(method, endpoint, data, false, requestOptions);
      }

      const err = new Error(error.response?.data?.message || error.message);
      err.responseData = error.response?.data || null;
      err.responseStatus = error.response?.status || null;
      throw err;
    }
  }

  // Test connection
  async testConnection() {
    try {
      // Try to login first
      const token = await this.#login();

      // Then try to get radcheck to verify API works
      const radcheck = await this.#apiRequest('get', '/api/radcheck');

      return {
        connected: true,
        message: 'Successfully connected to FreeRadius API',
        data: {
          token: token ? '***ENCRYPTED***' : null,
          apiVersion: this.#config.apiVersion,
          baseUrl: this.#config.baseUrl,
          radcheckCount: Array.isArray(radcheck) ? radcheck.length : 'N/A',
          endpoints: {
            radcheck: true,
            radreply: true,
            radusergroup: true,
            radacct: true
          }
        },
        timestamp: new Date().toISOString()
      };
    } catch (error) {
      console.error('[RADIUS] Test connection error:', error.message);
      return {
        connected: false,
        message: error.message,
        timestamp: new Date().toISOString()
      };
    }
  }

  // ---------------- RADGROUPREPLY API METHODS ----------------

  // Get all radgroupreply
  async getRadgroupreply(limit = 10000, offset = 0) {
    const params = {};
    if (limit) params.limit = limit;
    if (offset) params.offset = offset;
    return this.#apiRequest('get', '/api/radgroupreply', params);
  }

  // Get radgroupreply by groupname (with direct query + pagination fallback)
  async getRadgroupreplyByGroupname(groupname) {
    try {
      const direct = await this.#apiRequest('get', `/api/radgroupreply?groupname=${encodeURIComponent(groupname)}&limit=500`).catch(() => null);
      if (Array.isArray(direct) && direct.length > 0 && direct.every(entry => entry.groupname === groupname)) {
        return direct;
      }
      const matches = [];
      const seenFirstIds = new Set();
      let offset = 0;
      const limit = 1000;
      while (true) {
        const page = await this.getRadgroupreply(limit, offset);
        if (!Array.isArray(page) || page.length === 0) break;
        const firstId = page[0]?.id;
        if (firstId !== undefined && seenFirstIds.has(firstId)) break;
        if (firstId !== undefined) seenFirstIds.add(firstId);
        for (const entry of page) {
          if (entry.groupname === groupname) matches.push(entry);
        }
        offset += page.length;
      }
      return matches;
    } catch (error) {
      throw new Error(`Failed to get radgroupreply for group ${groupname}: ${error.message}`);
    }
  }

  // Get radgroupreply by ID
  async getRadgroupreplyById(id) {
    return this.#apiRequest('get', `/api/radgroupreply/${id}`);
  }

  // Create radgroupreply
  async createRadgroupreply(data) {
    const requiredFields = ['groupname', 'attribute', 'op', 'value'];
    const missingFields = requiredFields.filter(field => !data[field]);
    if (missingFields.length > 0) {
      throw new Error(`Missing required fields: ${missingFields.join(', ')}`);
    }
    return this.#apiRequest('post', '/api/radgroupreply', data);
  }

  // Update radgroupreply
  async updateRadgroupreply(id, data) {
    return this.#apiRequest('put', `/api/radgroupreply/${id}`, data);
  }

  // Delete radgroupreply
  async deleteRadgroupreply(id) {
    return this.#apiRequest('delete', `/api/radgroupreply/${id}`);
  }

  // ---------------- RADGROUPCHECK API METHODS ----------------

  // Get all radgroupcheck
  async getRadgroupcheck() {
    return this.#apiRequest('get', '/api/radgroupcheck');
  }

  // Get radgroupcheck by ID
  async getRadgroupcheckById(id) {
    return this.#apiRequest('get', `/api/radgroupcheck/${id}`);
  }

  // Create radgroupcheck
  async createRadgroupcheck(data) {
    const requiredFields = ['groupname', 'attribute', 'op', 'value'];
    const missingFields = requiredFields.filter(field => !data[field]);
    if (missingFields.length > 0) {
      throw new Error(`Missing required fields: ${missingFields.join(', ')}`);
    }
    return this.#apiRequest('post', '/api/radgroupcheck', data);
  }

  // Update radgroupcheck
  async updateRadgroupcheck(id, data) {
    return this.#apiRequest('put', `/api/radgroupcheck/${id}`, data);
  }

  // Delete radgroupcheck
  async deleteRadgroupcheck(id) {
    return this.#apiRequest('delete', `/api/radgroupcheck/${id}`);
  }

  // --- Public API Methods ---

  // NAS

  // ---------------- NAS API METHODS ----------------

  // Get all NAS
  async getNas() {
    try {
      return await this.#apiRequest('get', '/api/nas');
    } catch (error) {
      console.error('Error getting NAS list:', error);
      throw new Error(`Failed to get NAS list: ${error.message}`);
    }
  }


  // Get NAS by ID
  async getNasById(id) {
    try {
      return await this.#apiRequest('get', `/api/nas/${id}`);
    } catch (error) {
      console.error(`Error getting NAS ${id}:`, error);
      throw new Error(`Failed to get NAS ${id}: ${error.message}`);
    }
  }


  // Create NAS
  async createNas(data) {
    const requiredFields = ['nasname', 'shortname', 'type', 'ports', 'secret'];

    const missingFields = requiredFields.filter(field => !data[field]);

    if (missingFields.length > 0) {
      throw new Error(`Missing required fields: ${missingFields.join(', ')}`);
    }

    try {
      return await this.#apiRequest('post', '/api/nas', data);
    } catch (error) {
      console.error('Error creating NAS:', error);
      throw new Error(`Failed to create NAS: ${error.message}`);
    }
  }


  // Update NAS
  async updateNas(id, data) {
    try {
      return await this.#apiRequest('put', `/api/nas/${id}`, data);
    } catch (error) {
      console.error(`Error updating NAS ${id}:`, error);
      throw new Error(`Failed to update NAS ${id}: ${error.message}`);
    }
  }


  // Delete NAS
  async deleteNas(id) {
    console.log('Id', id);
    try {
      const response = await this.#apiRequest('delete', `/api/nas/${id}`);
      console.log('Response', response);
      return response;
    } catch (error) {
      console.error(`Error deleting NAS ${id}:`, error);
      throw new Error(`Failed to delete NAS ${id}: ${error.message}`);
    }
  }



  // Get all radcheck entries (with optional limit & offset query support)
  async getRadcheck(limit = 10000, offset = 0) {
    const params = {};
    if (limit) params.limit = limit;
    if (offset) params.offset = offset;
    return this.#apiRequest('get', '/api/radcheck', params);
  }

  // Get radcheck by ID
  async getRadcheckById(id) {
    return this.#apiRequest('get', `/api/radcheck/${id}`);
  }

  #invalidateRadcheckCache() {
    for (const key of RadiusClient.#tableCache.keys()) {
      if (key.includes(':user_index:radcheck:')) {
        RadiusClient.#tableCache.delete(key);
      }
    }
  }

  // Get radcheck by username (direct query fast path + parallel cached index fallback)
  async getRadcheckByUsername(username) {
    try {
      const cleanUser = String(username || '').trim();
      const targetLower = cleanUser.toLowerCase();
      if (!targetLower) return [];

      for (const ep of [
        `/api/radcheck/username/${encodeURIComponent(cleanUser)}`,
        `/api/radcheck/user/${encodeURIComponent(cleanUser)}`,
        `/api/radcheck?username=${encodeURIComponent(cleanUser)}&limit=500`
      ]) {
        const raw = await this.#apiRequest('get', ep, undefined, true, { silent: true }).catch(() => null);
        const rows = this.#unwrapRadiusRows(raw);
        if (
          Array.isArray(rows) &&
          rows.length > 0 &&
          rows.every((entry) => String(entry?.username || entry?.UserName || '').trim().toLowerCase() === targetLower)
        ) {
          return rows;
        }
      }

      const radcheckIndex = await this.#getPaginatedUserIndex('radcheck', '/api/radcheck', 200000, 15000);
      return radcheckIndex.get(targetLower) || [];
    } catch (error) {
      throw new Error(`Failed to get radcheck for username ${username}: ${error.message}`);
    }
  }

  // Create radcheck entry
  async createRadcheck(data) {
    const requiredFields = ['username', 'attribute', 'op', 'value'];
    const missingFields = requiredFields.filter(field => !data[field]);

    if (missingFields.length > 0) {
      throw new Error(`Missing required fields: ${missingFields.join(', ')}`);
    }

    const res = await this.#apiRequest('post', '/api/radcheck', data);
    this.#invalidateRadcheckCache();
    return res;
  }

  // Update radcheck entry
  async updateRadcheck(id, data) {
    const res = await this.#apiRequest('put', `/api/radcheck/${id}`, data);
    this.#invalidateRadcheckCache();
    return res;
  }

  // Delete radcheck entry
  async deleteRadcheck(id) {
    const res = await this.#apiRequest('delete', `/api/radcheck/${id}`);
    this.#invalidateRadcheckCache();
    return res;
  }

  // Get all radreply entries
  async getRadreply() {
    return this.#apiRequest('get', '/api/radreply');
  }

  // Get radreply by ID
  async getRadreplyById(id) {
    return this.#apiRequest('get', `/api/radreply/${id}`);
  }

  // Create radreply entry
  async createRadreply(data) {
    const requiredFields = ['username', 'attribute', 'op', 'value'];
    const missingFields = requiredFields.filter(field => !data[field]);

    if (missingFields.length > 0) {
      throw new Error(`Missing required fields: ${missingFields.join(', ')}`);
    }

    return this.#apiRequest('post', '/api/radreply', data);
  }

  // Update radreply entry
  async updateRadreply(id, data) {
    return this.#apiRequest('put', `/api/radreply/${id}`, data);
  }

  // Delete radreply entry
  async deleteRadreply(id) {
    return this.#apiRequest('delete', `/api/radreply/${id}`);
  }

  // Get all radusergroup entries
  async getRadusergroup(limit = 10000, offset = 0) {
    const params = {};
    if (limit) params.limit = limit;
    if (offset) params.offset = offset;
    return this.#apiRequest('get', '/api/radusergroup', params);
  }

  // Get radusergroup by ID
  async getRadusergroupById(id) {
    return this.#apiRequest('get', `/api/radusergroup/${id}`);
  }

  // Get radusergroup by username (with direct query + pagination fallback)
  async getRadusergroupByUsername(username) {
    try {
      const direct = await this.#apiRequest('get', `/api/radusergroup?username=${encodeURIComponent(username)}&limit=500`).catch(() => null);
      if (Array.isArray(direct) && (direct.length === 0 || direct.every(entry => entry.username === username))) {
        return direct;
      }
      const matches = [];
      const seenFirstIds = new Set();
      let offset = 0;
      const limit = 1000;
      while (true) {
        const page = await this.getRadusergroup(limit, offset);
        if (!Array.isArray(page) || page.length === 0) break;
        const firstId = page[0]?.id;
        if (firstId !== undefined && seenFirstIds.has(firstId)) break;
        if (firstId !== undefined) seenFirstIds.add(firstId);
        for (const entry of page) {
          if (entry.username === username) matches.push(entry);
        }
        offset += page.length;
      }
      return matches;
    } catch (error) {
      throw new Error(`Failed to get radusergroup for username ${username}: ${error.message}`);
    }
  }

  // Create radusergroup entry
  async createRadusergroup(data) {
    const requiredFields = ['username', 'groupname'];
    const missingFields = requiredFields.filter(field => !data[field]);

    if (missingFields.length > 0) {
      throw new Error(`Missing required fields: ${missingFields.join(', ')}`);
    }

    return this.#apiRequest('post', '/api/radusergroup', data);
  }

  // Update radusergroup entry
  async updateRadusergroup(id, data) {
    return this.#apiRequest('put', `/api/radusergroup/${id}`, data);
  }

  // Delete radusergroup entry
  async deleteRadusergroup(id) {
    return this.#apiRequest('delete', `/api/radusergroup/${id}`);
  }

  // Get all radacct entries
  async getRadacct() {
    return this.#apiRequest('get', '/api/radacct');
  }

  async getRadacctlimit(limit, offset = 0) {
    return this.#apiRequest('get', offset ? `/api/radacct?limit=${limit}&offset=${offset}` : `/api/radacct?limit=${limit}`);
  }

  async getNasreload(limit = 500) {
    return this.#apiRequest('get', `/api/nasreload?limit=${limit}`);
  }

  async getTable(table, limit = 500, offset = 0) {
    const allowedTables = {
      radcheck: () => this.getRadcheck(),
      radreply: () => this.getRadreply(),
      radusergroup: () => this.getRadusergroup(),
      radgroupreply: () => this.getRadgroupreply(),
      radgroupcheck: () => this.getRadgroupcheck(),
      radacct: () => this.getRadacctlimit(limit),
      radpostauth: () => this.getRadpostauthlimit(limit),
      nas: () => this.getNas(),
      nasreload: () => this.getNasreload(limit)
    };

    const loader = allowedTables[String(table || '').toLowerCase()];
    if (!loader) {
      throw new Error('Unsupported Radius table');
    }

    const rows = await loader();
    const list = Array.isArray(rows) ? rows : [];
    const start = Math.max(Number(offset) || 0, 0);
    const safeLimit = Math.min(Math.max(Number(limit) || 500, 1), 2000);

    return {
      table,
      rows: list.slice(start, start + safeLimit),
      total: list.length,
      limit: safeLimit,
      offset: start,
      hasMore: start + safeLimit < list.length
    };
  }

  // Get radacct by ID
  async getRadacctById(id) {
    return this.#apiRequest('get', `/api/radacct/${id}`);
  }

  static #tableCache = new Map();
  static #inFlightCache = new Map();

  async #getCachedTable(cacheKey, fetcher, ttlMs = 10000) {
    const fullKey = `${this.#config?.baseUrl || this.#ispId || ""}:${cacheKey}`;
    const cached = RadiusClient.#tableCache.get(fullKey);
    if (cached && Date.now() - cached.ts < ttlMs) return cached.data;

    if (RadiusClient.#inFlightCache.has(fullKey)) {
      return RadiusClient.#inFlightCache.get(fullKey);
    }

    const promise = (async () => {
      try {
        const data = await fetcher();
        if (Array.isArray(data)) {
          RadiusClient.#tableCache.set(fullKey, { ts: Date.now(), data });
        }
        return data;
      } catch (err) {
        if (cached && Array.isArray(cached.data)) {
          return cached.data;
        }
        throw err;
      } finally {
        RadiusClient.#inFlightCache.delete(fullKey);
      }
    })();

    RadiusClient.#inFlightCache.set(fullKey, promise);
    return promise;
  }

  #unwrapRadiusRows(payload) {
    if (Array.isArray(payload)) return payload;
    if (payload && typeof payload === 'object') {
      if (Array.isArray(payload.data)) return payload.data;
      if (Array.isArray(payload.rows)) return payload.rows;
      if (Array.isArray(payload.items)) return payload.items;
    }
    return null;
  }

  #normalizeRadacctRow(entry) {
    if (!entry || typeof entry !== 'object') return entry;
    const GW = 4294967296;
    const inOctets = Number(entry.acctinputoctets || 0) + Number(entry.acctinputgigawords || 0) * GW;
    const outOctets = Number(entry.acctoutputoctets || 0) + Number(entry.acctoutputgigawords || 0) * GW;
    const isOpen = !entry.acctstoptime || entry.acctstoptime === '0000-00-00 00:00:00';
    let sessionTime = Number(entry.acctsessiontime || 0);
    if (isOpen && sessionTime <= 0 && entry.acctstarttime) {
      const startMs = new Date(entry.acctstarttime).getTime();
      if (!isNaN(startMs) && startMs > 0) {
        sessionTime = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
      }
    }
    return {
      ...entry,
      acctinputoctets: inOctets,
      acctoutputoctets: outOctets,
      acctsessiontime: sessionTime,
      acctstoptime: isOpen ? null : entry.acctstoptime
    };
  }

  async #getPaginatedUserIndex(cacheName, endpointPath, maxRows = 100000, ttlMs = 20000) {
    const fullKey = `${this.#config?.baseUrl || this.#ispId || ''}:user_index:${cacheName}:${maxRows}`;
    const cached = RadiusClient.#tableCache.get(fullKey);
    if (cached && Date.now() - cached.ts < ttlMs) return cached.data;

    if (RadiusClient.#inFlightCache.has(fullKey)) {
      return RadiusClient.#inFlightCache.get(fullKey);
    }

    const promise = (async () => {
      try {
        const byUser = new Map();
        const seenFirstKeys = new Set();
        const pageSize = 1000;
        const batchConcurrency = 5;
        let offset = 0;
        let stopPaging = false;

        while (offset < maxRows && !stopPaging) {
          const offsets = [];
          for (let i = 0; i < batchConcurrency && offset + i * pageSize < maxRows; i++) {
            offsets.push(offset + i * pageSize);
          }

          const pages = await Promise.all(
            offsets.map((off) =>
              this.#apiRequest('get', `${endpointPath}?limit=${pageSize}&offset=${off}`, undefined, true, { silent: true })
                .then((res) => this.#unwrapRadiusRows(res))
                .catch(() => null)
            )
          );

          for (const page of pages) {
            if (!Array.isArray(page) || page.length === 0) {
              stopPaging = true;
              break;
            }
            const first = page[0];
            const firstKey = first?.radacctid ?? first?.id ?? first?.acctuniqueid ?? `${first?.username || ''}:${first?.authdate || first?.acctstarttime || ''}`;
            if (firstKey !== undefined && seenFirstKeys.has(firstKey)) {
              stopPaging = true;
              break;
            }
            if (firstKey !== undefined) seenFirstKeys.add(firstKey);

            for (const row of page) {
              const uname = String(row?.username || row?.UserName || '').trim().toLowerCase();
              if (!uname) continue;
              let list = byUser.get(uname);
              if (!list) {
                list = [];
                byUser.set(uname, list);
              }
              list.push(row);
            }

            if (page.length < pageSize) {
              stopPaging = true;
              break;
            }
          }

          offset += offsets.length * pageSize;
        }

        RadiusClient.#tableCache.set(fullKey, { ts: Date.now(), data: byUser });
        return byUser;
      } catch (err) {
        if (cached && cached.data instanceof Map) return cached.data;
        throw err;
      } finally {
        RadiusClient.#inFlightCache.delete(fullKey);
      }
    })();

    RadiusClient.#inFlightCache.set(fullKey, promise);
    return promise;
  }

  // Get radacct by username (supports direct filtered endpoints + paginated 100k index + active session merge)
  async getRadacctByUsername(username, limit = 1000) {
    try {
      const cleanUser = String(username || '').trim();
      const targetLower = cleanUser.toLowerCase();
      if (!targetLower) return [];

      // 1. Try direct username-filtered endpoints first
      for (const ep of [
        `/api/radacct/username/${encodeURIComponent(cleanUser)}`,
        `/api/radacct/user/${encodeURIComponent(cleanUser)}`,
        `/api/radacct?username=${encodeURIComponent(cleanUser)}&limit=${Math.min(limit, 500)}`
      ]) {
        const raw = await this.#apiRequest('get', ep, undefined, true, { silent: true }).catch(() => null);
        const rows = this.#unwrapRadiusRows(raw);
        if (
          Array.isArray(rows) &&
          rows.length > 0 &&
          rows.every((e) => String(e?.username || e?.UserName || '').trim().toLowerCase() === targetLower)
        ) {
          return rows
            .map((r) => this.#normalizeRadacctRow(r))
            .sort((a, b) => (Number(b.radacctid || 0) - Number(a.radacctid || 0)) || (new Date(b.acctstarttime || 0) - new Date(a.acctstarttime || 0)))
            .slice(0, limit);
        }
      }

      // 2. Fallback when FreeRADIUS API ignores `?username=` and returns global rows:
      //    Scan up to 100,000 recent radacct rows via shared cached index AND merge getActiveSessions()
      //    so long-running open PPPoE sessions (started days ago beyond top 1000 rows) are NEVER missed!
      const [acctIndex, activeSessions] = await Promise.all([
        this.#getPaginatedUserIndex('radacct', '/api/radacct', 100000, 20000),
        this.getActiveSessions().catch(() => [])
      ]);

      const mergedByKey = new Map();
      const addRow = (row) => {
        if (!row) return;
        const key = String(row.radacctid ?? row.id ?? row.acctuniqueid ?? `${row.acctsessionid || ''}:${row.acctstarttime || ''}`);
        if (!mergedByKey.has(key)) {
          mergedByKey.set(key, this.#normalizeRadacctRow(row));
        }
      };

      const indexedRows = acctIndex.get(targetLower) || [];
      for (const r of indexedRows) addRow(r);

      if (Array.isArray(activeSessions)) {
        for (const s of activeSessions) {
          if (String(s?.username || s?.UserName || '').trim().toLowerCase() === targetLower) {
            addRow(s);
          }
        }
      }

      return Array.from(mergedByKey.values())
        .sort((a, b) => (Number(b.radacctid || 0) - Number(a.radacctid || 0)) || (new Date(b.acctstarttime || 0) - new Date(a.acctstarttime || 0)))
        .slice(0, limit);
    } catch (error) {
      throw new Error(`Failed to get radacct for username ${username}: ${error.message}`);
    }
  }

  // Get all radpostauth entries
  async getRadpostauth() {
    return this.#apiRequest('get', '/api/radpostauth');
  }

  async getRadpostauthlimit(limit, offset = 0) {
    return this.#apiRequest('get', offset ? `/api/radpostauth?limit=${limit}&offset=${offset}` : `/api/radpostauth?limit=${limit}`);
  }

  // Get radpostauth by username (supports direct filtered endpoints + paginated 50k index)
  async getRadpostauthByUsername(username, limit = 1000) {
    try {
      const cleanUser = String(username || '').trim();
      const targetLower = cleanUser.toLowerCase();
      if (!targetLower) return [];

      for (const ep of [
        `/api/radpostauth/username/${encodeURIComponent(cleanUser)}`,
        `/api/radpostauth/user/${encodeURIComponent(cleanUser)}`,
        `/api/radpostauth?username=${encodeURIComponent(cleanUser)}&limit=${Math.min(limit, 500)}`
      ]) {
        const raw = await this.#apiRequest('get', ep, undefined, true, { silent: true }).catch(() => null);
        const rows = this.#unwrapRadiusRows(raw);
        if (
          Array.isArray(rows) &&
          rows.length > 0 &&
          rows.every((e) => String(e?.username || e?.UserName || '').trim().toLowerCase() === targetLower)
        ) {
          return rows.slice(0, limit);
        }
      }

      const postAuthIndex = await this.#getPaginatedUserIndex('radpostauth', '/api/radpostauth', 50000, 20000);
      return (postAuthIndex.get(targetLower) || []).slice(0, limit);
    } catch (error) {
      throw new Error(`Failed to get radpostauth for username ${username}: ${error.message}`);
    }
  }

  // Get active sessions (paginated to bypass RADIUS API per-request limit caps, deduplicated by lowercased username)
  async getActiveSessions(limit = 100000) {
    try {
      return await this.#getCachedTable(
        `active_sessions:${limit}`,
        async () => {
          const pageSize = 1000;
          const uniqueByUsername = new Map();
          const seenFirstKeys = new Set();
          let offset = 0;
          let totalFetched = 0;
          let consecutiveZeroActivePages = 0;
          let useActiveParam = true;

          while (totalFetched < limit) {
            let page = null;
            if (useActiveParam) {
              page = await this.#apiRequest('get', `/api/radacct?active=true&limit=${pageSize}&offset=${offset}`).catch(() => null);
              if (!Array.isArray(page)) {
                useActiveParam = false;
              }
            }
            if (!useActiveParam) {
              page = await this.#apiRequest('get', `/api/radacct?limit=${pageSize}&offset=${offset}`);
            }
            if (!Array.isArray(page) || page.length === 0) break;

            const firstKey = page[0]?.radacctid ?? page[0]?.id ?? page[0]?.acctuniqueid ?? page[0]?.acctsessionid;
            if (firstKey !== undefined && seenFirstKeys.has(firstKey)) {
              // RADIUS API ignored offset and returned the same page; avoid infinite loop.
              break;
            }
            if (firstKey !== undefined) seenFirstKeys.add(firstKey);

            let activeInPage = 0;
            for (const entry of page) {
              if (!entry.acctstoptime || entry.acctstoptime === '0000-00-00 00:00:00') {
                activeInPage++;
                const uname = String(entry?.username || entry?.UserName || '').trim().toLowerCase();
                if (!uname) continue;
                const existing = uniqueByUsername.get(uname);
                if (!existing) {
                  uniqueByUsername.set(uname, entry);
                } else {
                  const existingTime = new Date(existing.acctupdatetime || existing.acctstarttime || 0).getTime() || 0;
                  const entryTime = new Date(entry.acctupdatetime || entry.acctstarttime || 0).getTime() || 0;
                  const existingId = Number(existing.radacctid ?? existing.id ?? 0) || 0;
                  const entryId = Number(entry.radacctid ?? entry.id ?? 0) || 0;
                  if (entryTime > existingTime || (entryTime === existingTime && entryId > existingId)) {
                    uniqueByUsername.set(uname, entry);
                  }
                }
              }
            }

            totalFetched += page.length;
            offset += page.length;

            if (page.length < pageSize) break;

            if (activeInPage === 0 && uniqueByUsername.size > 0) {
              consecutiveZeroActivePages++;
              if (consecutiveZeroActivePages >= 15) break;
            } else {
              consecutiveZeroActivePages = 0;
            }
          }

          return Array.from(uniqueByUsername.values());
        },
        30000
      );
    } catch (error) {
      throw new Error(`Failed to get active sessions: ${error.message}`);
    }
  }

  async sendCoA(username, options = {}) {
    if (!username) {
      throw new Error('Username is required for Radius COA');
    }

    const action = options.action || 'disconnect';
    if (action === 'disconnect') {
      const sessionId = options.sessionId || options.acctSessionId;
      const reqOpts = { timeout: options.timeout, silent: options.silent };
      if (sessionId) {
        return this.#apiRequest('post', `/api/disconnect/session/${sessionId}`, null, true, reqOpts);
      } else {
        return this.#apiRequest('post', `/api/disconnect/${username}`, null, true, reqOpts);
      }
    }

    let activeSession = null;
    if (!options.sessionId && !options.acctSessionId) {
      try {
        const sessions = await this.getRadacctByUsername(username, 1000);
        activeSession = Array.isArray(sessions)
          ? sessions.find(entry => !entry.acctstoptime || entry.acctstoptime === '0000-00-00 00:00:00') || sessions[0]
          : null;
      } catch (error) {
        console.warn(`[RADIUS] Failed to resolve active session for ${username}: ${error.message}`);
      }
    }

    const payload = {
      username,
      action,
      nasIpAddress: options.nasIpAddress || options.nas || activeSession?.nasipaddress || activeSession?.nasIpAddress || undefined,
      framedIpAddress: options.framedIpAddress || options.framedIp || activeSession?.framedipaddress || activeSession?.framedIpAddress || undefined,
      sessionId: options.sessionId || options.acctSessionId || activeSession?.acctsessionid || activeSession?.acctSessionId || undefined,
      attributes: options.attributes || {}
    };

    return this.#apiRequest('post', '/api/coa', payload);
  }

  // --- Convenience Methods ---

  // Create a complete user
  async createUser(username, password, attributes = {}, groups = []) {
    const results = {};

    try {
      // 1. Create radcheck entry for password
      const radcheckData = {
        username: username,
        attribute: 'Cleartext-Password',
        op: ':=',
        value: password
      };
      results.radcheck = await this.createRadcheck(radcheckData);

      // Ensure Simultaneous-Use is set to 1 by default
      const hasSimUse = Object.keys(attributes).some(k => k.toLowerCase() === 'simultaneous-use');
      if (!hasSimUse) {
        attributes['Simultaneous-Use'] = '1';
      }

      // 2. Authentication constraints belong in radcheck; response attributes stay in radreply.
      if (Object.keys(attributes).length > 0) {
        results.radcheckAttributes = [];
        results.radreply = [];
        for (const [attribute, value] of Object.entries(attributes)) {
          const normalizedAttribute = String(attribute).toLowerCase();
          const isCheckAttribute = ['expiration', 'calling-station-id', 'nas-ip-address', 'simultaneous-use'].includes(normalizedAttribute);
          if (isCheckAttribute) {
            const checkResult = await this.createRadcheck({
              username,
              attribute,
              op: ['expiration', 'simultaneous-use'].includes(normalizedAttribute) ? ':=' : '==',
              value: String(value)
            });
            results.radcheckAttributes.push(checkResult);
          } else {
            const replyResult = await this.createRadreply({ username, attribute, op: ':=', value: String(value) });
            results.radreply.push(replyResult);
          }
        }
      }

      // 3. Sync groups if provided (update in-place when single group to prevent duplicates)
      if (groups.length === 1) {
        const groupResult = await this.updateUserGroup(username, groups[0]);
        results.radusergroup = groupResult ? [groupResult] : [];
      } else if (groups.length > 1) {
        const existing = await this.getRadusergroupByUsername(username).catch(() => []);
        for (const entry of existing) {
          if (entry.id && !groups.includes(entry.groupname)) {
            await this.deleteRadusergroup(entry.id).catch(() => {});
          }
        }
        results.radusergroup = [];
        for (const groupname of groups) {
          if (existing.some(e => e.groupname === groupname)) continue;
          const groupResult = await this.createRadusergroup({ username, groupname, priority: 0 });
          results.radusergroup.push(groupResult);
        }
      }

      return {
        success: true,
        message: `User ${username} created successfully`,
        data: results
      };
    } catch (error) {
      console.error(`Error creating user ${username}:`, error);
      throw new Error(`Failed to create user: ${error.message}`);
    }
  }

  /**
   * Update User Password in FreeRadius (radcheck)
   */
  async updateUserPassword(username, newPassword) {
    if (!username || !newPassword) {
      throw new Error('Username and new password are required');
    }

    try {
      const radcheckEntries = await this.getRadcheckByUsername(username);
      const passwordEntries = (Array.isArray(radcheckEntries) ? radcheckEntries : []).filter(
        entry => ['cleartext-password', 'user-password', 'md5-password', 'password'].includes(String(entry.attribute || '').toLowerCase())
      );

      if (passwordEntries.length > 0) {
        const [primary, ...duplicates] = passwordEntries;
        await this.updateRadcheck(primary.id, {
          username,
          attribute: 'Cleartext-Password',
          op: ':=',
          value: String(newPassword)
        });
        for (const dup of duplicates) {
          if (dup?.id) await this.deleteRadcheck(dup.id).catch(() => {});
        }
        console.log(`[RADIUS] Updated existing password radcheck for ${username}`);
      } else {
        await this.createRadcheck({
          username,
          attribute: 'Cleartext-Password',
          op: ':=',
          value: String(newPassword)
        });
        console.log(`[RADIUS] Created new password radcheck for ${username}`);
      }

      return {
        success: true,
        message: `Password for ${username} updated in FreeRADIUS successfully`
      };
    } catch (error) {
      console.error(`Error updating RADIUS password for ${username}:`, error);
      throw new Error(`Failed to update RADIUS password: ${error.message}`);
    }
  }

  /**
   * Update User Group in Radius (radusergroup)
   */
  async updateUserGroup(username, groupname) {
    try {
      const existingEntries = await this.getRadusergroupByUsername(username).catch(() => []);
      if (groupname) {
        if (existingEntries.length > 0) {
          const [primary, ...duplicates] = existingEntries;
          const updated = await this.updateRadusergroup(primary.id, {
            username,
            groupname,
            priority: primary.priority ?? 0
          });
          for (const dup of duplicates) {
            if (dup.id) await this.deleteRadusergroup(dup.id).catch(() => {});
          }
          return updated;
        }
        return await this.createRadusergroup({
          username,
          groupname,
          priority: 0
        });
      }
      for (const entry of existingEntries) {
        if (entry.id) {
          await this.deleteRadusergroup(entry.id).catch(() => {});
        }
      }
      return null;
    } catch (error) {
      console.error(`[RADIUS GROUP] Failed to update group for user ${username}:`, error.message);
      throw error;
    }
  }

  async fetchAllPaginated(fetchPage, pageSize = 1000) {
    const rows = [];
    const seenFirstIds = new Set();
    let offset = 0;
    while (true) {
      const page = await fetchPage(pageSize, offset);
      if (!Array.isArray(page) || page.length === 0) break;
      const firstId = page[0]?.id ?? page[0]?.radacctid;
      if (firstId !== undefined && seenFirstIds.has(firstId)) break;
      if (firstId !== undefined) seenFirstIds.add(firstId);
      rows.push(...page);
      if (page.length < pageSize) break;
      offset += page.length;
    }
    return rows;
  }

  async getBulkSyncSnapshot() {
    const [radcheckRows, radusergroupRows] = await Promise.all([
      this.fetchAllPaginated((limit, offset) => this.getRadcheck(limit, offset), 1000),
      this.fetchAllPaginated((limit, offset) => this.getRadusergroup(limit, offset), 1000),
    ]);

    const expirationByUser = new Map();
    const radcheckUsersSet = new Set();
    for (const row of radcheckRows) {
      const uname = String(row?.username || '').trim().toLowerCase();
      if (!uname) continue;
      radcheckUsersSet.add(uname);
      if (String(row?.attribute || '').trim().toLowerCase() === 'expiration') {
        if (!expirationByUser.has(uname)) expirationByUser.set(uname, []);
        expirationByUser.get(uname).push(row);
      }
    }

    const groupByUser = new Map();
    for (const row of radusergroupRows) {
      const uname = String(row?.username || '').trim().toLowerCase();
      if (!uname) continue;
      if (!groupByUser.has(uname)) groupByUser.set(uname, []);
      groupByUser.get(uname).push(row);
    }

    return {
      expirationByUser,
      groupByUser,
      radcheckUsersSet,
      radcheckTotal: radcheckRows.length,
      radusergroupTotal: radusergroupRows.length,
    };
  }

  async upsertUserGroupDirect(username, groupname, existingEntries = []) {
    const entries = Array.isArray(existingEntries) ? existingEntries : [];
    if (groupname) {
      if (entries.length > 0) {
        const [primary, ...duplicates] = entries;
        let result = primary;
        if (primary.groupname !== groupname || primary.username !== username) {
          result = await this.updateRadusergroup(primary.id, {
            username,
            groupname,
            priority: primary.priority ?? 0
          });
        }
        for (const dup of duplicates) {
          if (dup?.id) await this.deleteRadusergroup(dup.id).catch(() => {});
        }
        return result;
      }
      return await this.createRadusergroup({
        username,
        groupname,
        priority: 0
      });
    }
    for (const entry of entries) {
      if (entry?.id) await this.deleteRadusergroup(entry.id).catch(() => {});
    }
    return null;
  }

  async upsertExpirationDirect(username, date, existingExpirationEntries = []) {
    const expirationDate = date instanceof Date ? date : new Date(date);
    if (Number.isNaN(expirationDate.getTime())) throw new Error('Invalid expiration date');
    const formattedDate = formatRadiusExpiration(expirationDate);
    const entries = Array.isArray(existingExpirationEntries) ? existingExpirationEntries : [];

    if (entries.length > 0) {
      const [keep, ...duplicates] = entries;
      let result = keep;
      if (keep.value !== formattedDate || keep.op !== ':=' || keep.username !== username) {
        result = await this.updateRadcheck(keep.id, {
          username,
          attribute: keep.attribute || 'Expiration',
          op: ':=',
          value: formattedDate
        });
      }
      for (const dup of duplicates) {
        if (dup?.id) await this.deleteRadcheck(dup.id).catch(() => {});
      }
      return result;
    }

    return await this.createRadcheck({
      username,
      attribute: 'Expiration',
      op: ':=',
      value: formattedDate
    });
  }

  /**
   * Update User Expiration in Radius
   */
  async updateExpiration(username, date) {
    const key = `${this.#ispId}:${username}`;
    const previous = expirationSyncs.get(key) || Promise.resolve();
    const current = previous.catch(() => {}).then(() => this.#syncExpiration(username, date));
    expirationSyncs.set(key, current);
    try {
      return await current;
    } finally {
      if (expirationSyncs.get(key) === current) expirationSyncs.delete(key);
    }
  }

  async #syncExpiration(username, date) {
    try {
      const expirationDate = date instanceof Date ? date : new Date(date);
      if (Number.isNaN(expirationDate.getTime())) throw new Error('Invalid expiration date');

      console.log('[RADIUS EXPIRATION] Sync started', {
        username,
        expiration: formatRadiusExpiration(expirationDate),
        timezone: 'Asia/Kathmandu'
      });

      const [radcheck, directReplies] = await Promise.all([
        this.getRadcheckByUsername(username),
        this.#apiRequest('get', `/api/radreply?username=${encodeURIComponent(username)}&limit=200`).catch(() => [])
      ]);
      const expirationEntries = (Array.isArray(radcheck) ? radcheck : []).filter(entry =>
        String(entry.attribute || '').toLowerCase() === 'expiration'
      );
      const staleReplyEntries = (Array.isArray(directReplies) ? directReplies : []).filter(entry =>
        entry.username === username && String(entry.attribute || '').toLowerCase() === 'expiration'
      );
      await Promise.all(staleReplyEntries.map(entry => this.deleteRadreply(entry.id)));
      if (staleReplyEntries.length) {
        console.log('[RADIUS EXPIRATION] Removed stale radreply entries', {
          username,
          entryIds: staleReplyEntries.map(entry => entry.id)
        });
      }

      const formattedDate = formatRadiusExpiration(expirationDate);

      if (expirationEntries.length) {
        const [keep, ...duplicates] = expirationEntries;
        const result = await this.updateRadcheck(keep.id, {
          username,
          attribute: keep.attribute || 'Expiration',
          op: ':=',
          value: formattedDate
        });
        await Promise.all(duplicates.map(entry => this.deleteRadcheck(entry.id)));
        console.log('[RADIUS EXPIRATION] Existing radcheck updated', {
          username,
          entryIds: [keep.id],
          removedDuplicateIds: duplicates.map(entry => entry.id),
          value: formattedDate
        });
        return result;
      } else {
        const result = await this.createRadcheck({
          username,
          attribute: 'Expiration',
          op: ':=',
          value: formattedDate
        });
        console.log('[RADIUS EXPIRATION] New radcheck created', { username, value: formattedDate });
        return result;
      }
    } catch (error) {
      console.error('[RADIUS EXPIRATION] Sync failed', {
        username,
        expiration: (() => { try { return formatRadiusExpiration(date); } catch { return String(date); } })(),
        timezone: 'Asia/Kathmandu',
        error: error.message,
        responseStatus: error.responseStatus || null,
        responseData: error.responseData || null
      });
      throw error;
    }
  }

  // Get user details

  async getUser(username) {
    try {
      const [
        radcheck,
        radreply,
        radusergroup,
        radacct,
        radpostauth
      ] = await Promise.all([
        this.getRadcheckByUsername(username),
        this.getRadreply().then(data =>
          Array.isArray(data) ? data.filter(entry => entry.username === username) : []
        ),
        this.getRadusergroupByUsername(username),
        this.getRadacctByUsername(username, 50),
        this.getRadpostauthByUsername(username, 50).catch(() => [])
      ]);
      const groupNames = [...new Set(radusergroup.map((entry) => entry.groupname).filter(Boolean))];
      const allGroupReplies = groupNames.length ? await this.getRadgroupreply() : [];
      const allGroupChecks = groupNames.length ? await this.getRadgroupcheck() : [];
      const radgroupreply = Array.isArray(allGroupReplies)
        ? allGroupReplies.filter((entry) => groupNames.includes(entry.groupname))
        : [];
      const radgroupcheck = Array.isArray(allGroupChecks)
        ? allGroupChecks.filter((entry) => groupNames.includes(entry.groupname))
        : [];

      return {
        username,
        radcheck,
        radreply,
        radusergroup,
        radgroupreply,
        radgroupcheck,
        radacct,
        radpostauth,
        hasActiveSession: radacct.some(entry =>
          !entry.acctstoptime || entry.acctstoptime === '0000-00-00 00:00:00'
        )
      };
    } catch (error) {
      throw new Error(`Failed to get user ${username}: ${error.message}`);
    }
  }

  // Delete user completely
  async deleteUser(username) {
    try {
      const results = {};

      // Get all entries for this user
      const radcheckEntries = await this.getRadcheckByUsername(username);
      const radreplyEntries = await this.getRadreply().then(data =>
        Array.isArray(data) ? data.filter(entry => entry.username === username) : []
      );
      const radusergroupEntries = await this.getRadusergroupByUsername(username);

      // Delete radcheck entries
      for (const entry of radcheckEntries) {
        await this.deleteRadcheck(entry.id);
      }
      results.radcheckDeleted = radcheckEntries.length;

      // Delete radreply entries
      for (const entry of radreplyEntries) {
        await this.deleteRadreply(entry.id);
      }
      results.radreplyDeleted = radreplyEntries.length;

      // Delete radusergroup entries
      for (const entry of radusergroupEntries) {
        await this.deleteRadusergroup(entry.id);
      }
      results.radusergroupDeleted = radusergroupEntries.length;

      return {
        success: true,
        message: `User ${username} deleted successfully`,
        data: results
      };
    } catch (error) {
      console.error(`Error deleting user ${username}:`, error);
      throw new Error(`Failed to delete user: ${error.message}`);
    }
  }

  // List all users
  async listUsers(limit = 100, offset = 0) {
    try {
      const fetchLimit = (!limit || limit <= 0) ? 50000 : Math.max(10000, Number(limit) + Number(offset));
      const radcheckEntries = await this.getRadcheck(fetchLimit, 0);

      if (!Array.isArray(radcheckEntries)) {
        return {
          users: [],
          total: 0,
          limit,
          offset
        };
      }

      // Extract unique usernames
      const uniqueUsernames = [...new Set(radcheckEntries.map(entry => entry.username))];

      // Apply pagination (if limit is 0 or negative, return all)
      const paginatedUsernames = (!limit || limit <= 0)
        ? uniqueUsernames.slice(offset)
        : uniqueUsernames.slice(offset, offset + limit);

      // Get user details for paginated users
      const usersWithDetails = await Promise.all(
        paginatedUsernames.map(async username => ({
          username,
          hasPassword: radcheckEntries.some(entry =>
            entry.username === username &&
            (entry.attribute === 'Cleartext-Password' || entry.attribute === 'MD5-Password')
          ),
          entryCount: radcheckEntries.filter(entry => entry.username === username).length
        }))
      );

      const parsedLimit = (!limit || limit <= 0) ? uniqueUsernames.length : limit;

      return {
        users: usersWithDetails,
        total: uniqueUsernames.length,
        limit: parsedLimit,
        offset,
        hasMore: (!limit || limit <= 0) ? false : (offset + parsedLimit < uniqueUsernames.length)
      };
    } catch (error) {
      console.error('Error listing users:', error);
      throw new Error(`Failed to list users: ${error.message}`);
    }
  }


  // List all NAS
  async listNas(limit = 100, offset = 0) {
    try {
      const nasEntries = await this.getNas();

      if (!Array.isArray(nasEntries)) {
        return {
          nas: [],
          total: 0,
          limit,
          offset
        };
      }

      // Apply pagination
      const paginatedNas = nasEntries.slice(offset, offset + limit);

      return {
        nas: paginatedNas,
        total: nasEntries.length,
        limit,
        offset,
        hasMore: offset + limit < nasEntries.length
      };
    } catch (error) {
      console.error('Error listing NAS:', error);
      throw new Error(`Failed to list NAS: ${error.message}`);
    }
  }

  // --- New Disconnect & Sessions API Endpoints ---
  async listNasDevices() {
    return this.#apiRequest('get', '/api/nas-devices');
  }

  async listActiveSessions(limit = 100, offset = 0) {
    return this.#apiRequest('get', '/api/sessions', { limit, offset });
  }

  async getSessionInfo(username) {
    return this.#apiRequest('get', `/api/sessions/${username}`);
  }

  async disconnectUser(username) {
    return this.#apiRequest('post', `/api/disconnect/${username}`);
  }

  async disconnectAllSessions(username) {
    return this.#apiRequest('post', `/api/disconnect/${username}/all`);
  }

  async disconnectBySessionId(sessionId) {
    return this.#apiRequest('post', `/api/disconnect/session/${sessionId}`);
  }

  async disconnectUserSession(username) {
    if (!username) return;
    let disconnectedBySessionId = false;
    try {
      const sessionInfo = await this.getSessionInfo(username);
      const sessions = Array.isArray(sessionInfo)
        ? sessionInfo
        : Array.isArray(sessionInfo?.sessions)
          ? sessionInfo.sessions
          : Array.isArray(sessionInfo?.data)
            ? sessionInfo.data
            : Array.isArray(sessionInfo?.data?.sessions)
              ? sessionInfo.data.sessions
              : [];
      const activeSessions = sessions.filter(
        session => !session.acctstoptime && !session.acctStopTime && !session.stop_time
      );
      for (const session of activeSessions) {
        const sessionId = session.acctsessionid || session.acctSessionId || session.session_id || session.sessionId;
        if (!sessionId) continue;
        await this.disconnectBySessionId(sessionId);
        disconnectedBySessionId = true;
      }
    } catch (error) {
      console.warn(`[RADIUS] Session-ID disconnect attempt failed for ${username}:`, error.message);
    }

    if (!disconnectedBySessionId) {
      try {
        await this.disconnectAllSessions(username);
      } catch (error) {
        console.warn(`[RADIUS] Username-wide disconnect failed for ${username}:`, error.message);
      }
    }
  }






  // Get system stats
  async getSystemStats() {
    try {
      const [
        radcheck,
        radreply,
        radusergroup,
        radacct,
        activeSessions
      ] = await Promise.all([
        this.getRadcheck(),
        this.getRadreply(),
        this.getRadusergroup(),
        this.getRadacct(),
        this.getActiveSessions()
      ]);

      const uniqueUsers = Array.isArray(radcheck) ?
        new Set(radcheck.map(entry => String(entry?.username || '').trim().toLowerCase()).filter(Boolean)).size : 0;

      const uniqueActiveCount = Array.isArray(activeSessions)
        ? new Set(
            activeSessions
              .map(entry => String(entry?.username || entry?.UserName || '').trim().toLowerCase())
              .filter(Boolean)
          ).size
        : 0;

      return {
        timestamp: new Date().toISOString(),
        counts: {
          radcheck: Array.isArray(radcheck) ? radcheck.length : 0,
          radreply: Array.isArray(radreply) ? radreply.length : 0,
          radusergroup: Array.isArray(radusergroup) ? radusergroup.length : 0,
          radacct: Array.isArray(radacct) ? radacct.length : 0,
          activeSessions: uniqueActiveCount
        },
        uniqueUsers,
        summary: {
          totalUsers: uniqueUsers,
          totalEntries: (Array.isArray(radcheck) ? radcheck.length : 0) +
            (Array.isArray(radreply) ? radreply.length : 0) +
            (Array.isArray(radusergroup) ? radusergroup.length : 0),
          activeConnections: uniqueActiveCount
        }
      };
    } catch (error) {
      console.error('Error getting system stats:', error);
      throw new Error(`Failed to get system stats: ${error.message}`);
    }
  }

  // Get health status
  async getHealth() {
    try {
      const response = await this.#api.get('/health', { timeout: 5000 });
      return {
        status: response.data?.status || 'unknown',
        timestamp: new Date().toISOString(),
        data: response.data
      };
    } catch (error) {
      return {
        status: 'error',
        message: error.message,
        timestamp: new Date().toISOString()
      };
    }
  }

  #editableTable(table) {
    const normalized = String(table || '').trim().toLowerCase();
    const editable = new Set(['radcheck', 'radreply', 'radusergroup', 'radgroupreply', 'radgroupcheck', 'nas']);
    if (!editable.has(normalized)) {
      const error = new Error(`Table '${table}' is not editable`);
      error.statusCode = 400;
      throw error;
    }
    return normalized;
  }

  async createTableRow(table, data) {
    const normalized = this.#editableTable(table);
    return this.#apiRequest('post', `/api/${normalized}`, { ...(data || {}), ispId: this.#config.ispId });
  }

  async updateTableRow(table, id, data) {
    const normalized = this.#editableTable(table);
    await this.#assertTableRowOwned(normalized, id);
    return this.#apiRequest('put', `/api/${normalized}/${encodeURIComponent(id)}`, { ...(data || {}), ispId: this.#config.ispId });
  }

  async deleteTableRow(table, id) {
    const normalized = this.#editableTable(table);
    await this.#assertTableRowOwned(normalized, id);
    return this.#apiRequest('delete', `/api/${normalized}/${encodeURIComponent(id)}`);
  }

  async #assertTableRowOwned(table, id) {
    const result = await this.getTable(table, 2000, 0);
    const rows = Array.isArray(result?.rows) ? result.rows : Array.isArray(result) ? result : [];
    const owned = rows.some((row) => String(row.id ?? row.ID) === String(id));
    if (!owned) {
      const error = new Error('Radius record was not found for the authenticated ISP');
      error.statusCode = 404;
      throw error;
    }
  }
}

module.exports = { RadiusClient };
