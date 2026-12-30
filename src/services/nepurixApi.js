// services/nepurixApi.js
const axios = require('axios');
const { PrismaClient } = require('@prisma/client');
const { SERVICE_CODES } = require('../lib/serviceConstants');
const prisma = new PrismaClient();

class NepurixClient {
  #config;
  #cache;
  #api;

  constructor(config) {
    this.#config = config;
    this.#cache = {
      token: null,
      expiresUtc: null,
      companyKey: null,
    };

    this.#api = axios.create({
      baseURL: this.#config.baseUrl,
      headers: { 'Content-Type': 'application/json' },
      validateStatus: () => true,
      timeout: 15000,
    });
  }

  /**
   * Factory method to create NepurixClient using service code
   * @param {number} ispId - ISP ID from middleware
   * @returns {Promise<NepurixClient>} Configured client instance
   */
  static async create(ispId) {
    if (!ispId) throw new Error('ISP ID is required to create a Nepurix client.');

    // Fetch service configuration using service code
    const nepurixService = await prisma.iSPService.findFirst({
      where: {
        ispId: ispId,
        service: { code: SERVICE_CODES.NEPURIX },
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

    if (!nepurixService || !nepurixService.baseUrl) {
      throw new Error(`Nepurix service is not configured or enabled for ISP ID: ${ispId}`);
    }

    // Map credentials to key-value object
    const credentials = {};
    nepurixService.credentials.forEach(cred => {
      credentials[cred.key] = cred.value;
    });

    const username = credentials.username;
    const password = credentials.password;

    if (!username || !password) {
      throw new Error(`Missing credentials for Nepurix service. Required: username, password`);
    }

    return new NepurixClient({
      baseUrl: nepurixService.baseUrl,
      username: username,
      password: password,
      apiVersion: nepurixService.apiVersion || 'v1',
      config: nepurixService.config || {},
      ispId: ispId
    });
  }

  // Helper method to get service status
  static async getServiceStatus(ispId) {
    try {
      const service = await prisma.iSPService.findFirst({
        where: {
          ispId: ispId,
          service: { code: SERVICE_CODES.NEPURIX },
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

      return {
        enabled: service.isActive && service.isEnabled,
        configured: !!service.baseUrl && hasValidCredentials,
        isActive: service.isActive,
        isEnabled: service.isEnabled,
        baseUrl: service.baseUrl,
        hasCredentials,
        hasValidCredentials,
        serviceName: service.service.name,
        lastUpdated: service.updatedAt
      };
    } catch (error) {
      console.error('Error getting Nepurix service status:', error);
      return {
        enabled: false,
        configured: false,
        error: error.message
      };
    }
  }

  // prefer Error/Errors/message field, fallback to Message only if status is not 2xx
  static #pickApiError(data, status = 200) {
    if (!data) return null;
    const pick = (v) => {
      if (Array.isArray(v)) return v.length ? v.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join(', ') : null;
      if (v && typeof v === 'object') return JSON.stringify(v);
      const s = v == null ? '' : String(v).trim();
      return s || null;
    };
    if (status >= 200 && status < 300) {
      return pick(data?.Error) ?? pick(data?.Errors) ?? null;
    }
    return pick(data?.Error) ?? pick(data?.Errors) ?? pick(data?.message) ?? pick(data?.Message) ?? null;
  }

  // Try to login on token endpoint
  async #login() {
    // Nepurix endpoint is POST /api/v1/token (or /token as fallback)
    const tryPaths = ['/api/v1/token', '/token'];

    for (const p of tryPaths) {
      try {
        console.log(`[NEPURIX LOGIN REQUEST] POST ${p}`);
        const res = await this.#api.post(p, {
          userName: this.#config.username,
          password: this.#config.password,
        });

        const apiErr = NepurixClient.#pickApiError(res.data, res.status);
        if (res.status === 200 && res.data?.token && !apiErr) {
          const { token, expires_utc } = res.data;
          this.#cache.token = token;
          
          let expires = expires_utc ? new Date(expires_utc) : null;
          if (!expires) {
            try {
              const jwt = require('jsonwebtoken');
              const decoded = jwt.decode(token);
              if (decoded && decoded.exp) {
                expires = new Date(decoded.exp * 1000);
              }
            } catch (jwtErr) {
              // ignore
            }
          }
          this.#cache.expiresUtc = expires;
          console.log(`[NEPURIX LOGIN SUCCESS] POST ${p} - Token received successfully`);

          // fetch company
          const companyPaths = ['/api/v1/company', '/company'];
          let companyRes = null;
          for (const cp of companyPaths) {
            console.log(`[NEPURIX COMPANY REQUEST] GET ${cp}`);
            companyRes = await this.#api.get(cp, {
              headers: { Authorization: `Bearer ${token}` },
            });
            const companyErr = NepurixClient.#pickApiError(companyRes.data, companyRes.status);
            if (companyRes.status === 200 && !companyErr && Array.isArray(companyRes.data?.Data)) {
              console.log(`[NEPURIX COMPANY SUCCESS] GET ${cp} - Details: ${JSON.stringify(companyRes.data)}`);
              break;
            }
          }

          const companyErr = NepurixClient.#pickApiError(companyRes?.data, companyRes?.status);
          if (companyRes?.status !== 200 || companyErr) {
            const msg = companyErr || `Failed to fetch company: ${companyRes?.status}`;
            console.error(`[NEPURIX COMPANY ERROR] - Error:`, msg, companyRes?.data);
            return { Error: msg, Status: companyRes?.status, Data: companyRes?.data };
          }

          const companies = companyRes.data?.Data;
          if (!Array.isArray(companies) || companies.length === 0) {
            console.error(`[NEPURIX COMPANY ERROR] - No company found for account`);
            return { Error: 'No company found for this account', Status: companyRes.status, Data: companyRes.data };
          }

          this.#cache.companyKey = companies[0].Key;
          return token;
        }

        const msg = apiErr || `Login failed: ${res.status}`;
        console.error(`[NEPURIX LOGIN FAIL] POST ${p} - Status: ${res.status} - Response:`, JSON.stringify(res.data));
        continue;
      } catch (err) {
        console.error(`[NEPURIX LOGIN EXCEPTION] POST ${p} - Error:`, err.message);
        continue;
      }
    }

    return { Error: 'Login failed for all token endpoints' };
  }

  // returns token string or { Error, ... }
  async #getValidToken() {
    const bufferMs = 5 * 60 * 1000;
    const now = Date.now();
    const expiresMs = this.#cache.expiresUtc ? new Date(this.#cache.expiresUtc).getTime() : null;

    if (!this.#cache.token || (expiresMs && now >= (expiresMs - bufferMs))) {
      const loginResult = await this.#login();
      if (loginResult && typeof loginResult === 'object' && loginResult.Error) return loginResult;
      return loginResult;
    }
    return this.#cache.token;
  }

  // central API request
  async #apiRequest(path, method = 'GET', data = null, opts = {}) {
    try {
      let token = null;
      if (!opts.skipAuth) {
        const t = await this.#getValidToken();
        if (t && typeof t === 'object' && t.Error) return t;
        token = t;
      }

      const headers = {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(this.#cache.companyKey ? { 'X-Company-Key': this.#cache.companyKey } : {}),
        ...(opts.extraHeaders || {}),
      };

      const urlPath = path.startsWith('/') ? path : `/${path}`;
      console.log(`[NEPURIX REQUEST] ${method} ${urlPath} - Data: ${JSON.stringify(data)}`);
      const res = await this.#api.request({ url: urlPath, method, headers, data });

      const isListEndpoint = 
        urlPath.includes('/sales-invoices') ||
        urlPath.includes('/customer') ||
        urlPath.includes('/item-batch') ||
        urlPath.includes('/item') ||
        urlPath.includes('/payment-mode') ||
        urlPath.includes('/package') ||
        urlPath.includes('/tax') ||
        urlPath.includes('/fintag') ||
        urlPath.includes('/company');
      const isBatchList = urlPath.includes('/item-batch');
      const isSingleGet = !isBatchList && (/(?:^|[?&])id=/i.test(urlPath) || /(?:^|[?&])invoiceId=/i.test(urlPath));

      if (method === 'GET' && res.status === 404 && isListEndpoint && !isSingleGet) {
        console.log(`[NEPURIX RESPONSE SUCCESS] ${method} ${urlPath} - Status: 404 (Empty List) - Data: {"Data":[]}`);
        
        await prisma.serviceLog.create({
          data: {
            ispId: Number(this.#config.ispId || 1),
            serviceCode: 'NEPURIX',
            operation: `${method} ${urlPath}`,
            status: 'success',
            message: 'Status: 404 (Empty List)',
            data: {
              request: { data },
              response: { Data: [], Message: 'Empty List normalized from 404' }
            }
          }
        }).catch(e => console.error('Failed to save service log', e));

        return { Data: [], Success: true, Message: 'Empty list' };
      }

      const apiErr = NepurixClient.#pickApiError(res.data, res.status);
      if (res.status >= 200 && res.status < 300 && !apiErr) {
        const isBulkList =
          method === 'GET' &&
          (urlPath === '/api/v1/item' ||
            urlPath.startsWith('/api/v1/item-batch') ||
            urlPath === '/api/v1/customer' ||
            urlPath === '/api/v1/sales-invoices');
        if (isBulkList) {
          const itemCount = Array.isArray(res.data?.Data) ? res.data.Data.length : (Array.isArray(res.data) ? res.data.length : 0);
          console.log(`[NEPURIX RESPONSE SUCCESS] ${method} ${urlPath} - Status: ${res.status} - Records: ${itemCount}`);
        } else {
          const rawJson = JSON.stringify(res.data);
          const preview = rawJson.length > 2000 ? `${rawJson.slice(0, 2000)}... [truncated ${rawJson.length} chars]` : rawJson;
          console.log(`[NEPURIX RESPONSE SUCCESS] ${method} ${urlPath} - Status: ${res.status} - Data: ${preview}`);
        }
        
        await prisma.serviceLog.create({
          data: {
            ispId: Number(this.#config.ispId || 1),
            serviceCode: 'NEPURIX',
            operation: `${method} ${urlPath}`,
            status: 'success',
            message: `Status: ${res.status}`,
            data: {
              request: { data },
              response: isBulkList
                ? { cachedSummary: true, count: Array.isArray(res.data?.Data) ? res.data.Data.length : (Array.isArray(res.data) ? res.data.length : 0) }
                : res.data
            }
          }
        }).catch(e => console.error('Failed to save service log', e));

        return res.data;
      }

      const errMsg = apiErr || `Unexpected API error: ${res.status}`;
      console.error(`[NEPURIX RESPONSE ERROR] ${method} ${urlPath} - Status: ${res.status} - Error:`, errMsg, `Response Data: ${JSON.stringify(res.data)}`);
      
      await prisma.serviceLog.create({
        data: {
          ispId: Number(this.#config.ispId || 1),
          serviceCode: 'NEPURIX',
          operation: `${method} ${urlPath}`,
          status: 'failed',
          message: String(errMsg),
          data: {
            request: { data },
            response: res.data
          }
        }
      }).catch(e => console.error('Failed to save service log', e));

      return { Error: errMsg, Status: res.status, Data: res.data };
    } catch (err) {
      if (err?.response?.data) {
        const apiErr = NepurixClient.#pickApiError(err.response.data, err.response.status) || JSON.stringify(err.response.data);
        console.error(`[NEPURIX API EXCEPTION ERROR] ${method} ${path} - Status: ${err.response.status} - Error:`, apiErr);
        
        await prisma.serviceLog.create({
          data: {
            ispId: Number(this.#config.ispId || 1),
            serviceCode: 'NEPURIX',
            operation: `${method} ${path}`,
            status: 'failed',
            message: String(apiErr),
            data: {
              request: { data },
              errorResponse: err.response.data
            }
          }
        }).catch(e => console.error('Failed to save service log', e));

        return { Error: apiErr, Status: err.response.status, Data: err.response.data };
      }
      console.error(`[NEPURIX API NETWORK ERROR] ${method} ${path} - Error:`, err.message);
      
      await prisma.serviceLog.create({
        data: {
          ispId: Number(this.#config.ispId || 1),
          serviceCode: 'NEPURIX',
          operation: `${method} ${path}`,
          status: 'failed',
          message: err.message,
          data: {
            request: { data }
          }
        }
      }).catch(e => console.error('Failed to save service log', e));

      return { Error: err.message || 'Network or unknown error' };
    }
  }

  #normalizeResult(res, fallback = null) {
    if (res == null) return fallback;
    if (res && typeof res === 'object' && res.Error) return res;
    if (res && typeof res === 'object' && res.Success === false) {
      const errMsg = res.Message || (Array.isArray(res.Errors) ? res.Errors.join(', ') : '') || 'Nepurix API returned Success=false';
      return { ...res, Error: errMsg };
    }
    return res?.Data ?? res;
  }

  // Test connection method
  async testConnection() {
    try {
      const result = await this.auth.login();
      return {
        connected: !result.Error,
        message: result.Error || 'Successfully connected to Nepurix API',
        timestamp: new Date().toISOString()
      };
    } catch (error) {
      return {
        connected: false,
        message: error.message,
        timestamp: new Date().toISOString()
      };
    }
  }

  // --- Public API methods ---
  auth = {
    login: async () => {
      const tokenOrErr = await this.#getValidToken();
      if (tokenOrErr && typeof tokenOrErr === 'object' && tokenOrErr.Error) return tokenOrErr;
      return { token: tokenOrErr };
    },
  };

  company = {
    list: async () => {
      const res = await this.#apiRequest('/api/v1/company', 'GET');
      return this.#normalizeResult(res, []);
    },
  };

  customer = {
    list: async () => {
      const res = await this.#apiRequest('/api/v1/customer', 'GET');
      return this.#normalizeResult(res, []);
    },
    create: async (payload) => {
      const norm = (v) => String(v || '').trim().replace(/\s+/g, ' ').toLowerCase();
      const normPhone = (v) => {
        const d = String(v || '').replace(/\D/g, '');
        return d.length >= 7 ? d.slice(-10) : d;
      };
      const targetName = norm(payload?.name || payload?.Name);
      const targetUser = norm(payload?.username || payload?.Username || payload?.UserName || payload?.userName);
      const targetRef = norm(payload?.referenceId || payload?.ReferenceId);
      const targetPhone = normPhone(payload?.phone || payload?.Phone || payload?.mobile || payload?.Mobile);
      const targetId = payload?.accountingCustomerId ? String(payload.accountingCustomerId).trim() : '';

      const findInList = (list) => {
        if (!Array.isArray(list) || !list.length) return null;
        if (targetId) {
          const hit = list.find(c => String(c?.Id ?? c?.id ?? '').trim() === targetId);
          if (hit) return hit;
        }
        if (targetUser || targetRef) {
          const hit = list.find(c => {
            const u = norm(c?.Username ?? c?.UserName ?? c?.username ?? c?.ReferenceId ?? c?.referenceId);
            return u && ((targetUser && u === targetUser) || (targetRef && u === targetRef));
          });
          if (hit) return hit;
        }
        if (targetPhone) {
          const hit = list.find(c => normPhone(c?.Phone ?? c?.phone ?? c?.Mobile ?? c?.mobile) === targetPhone);
          if (hit) return hit;
        }
        if (targetName) {
          const hit = list.find(c => norm(c?.Name ?? c?.name) === targetName);
          if (hit) return hit;
        }
        return null;
      };

      // 1. Check if customer already exists in Nepurix (match by ID, username, referenceId, phone, or full name)
      try {
        const list = await this.customer.list();
        const existing = findInList(list);
        if (existing) return { ...existing, _matchedExisting: true };
      } catch (err) {
        console.error('[NEPURIX] Failed to check existing customers:', err.message);
      }

      // 2. Create customer via Nepurix POST /api/v1/customer-save
      const resolvedUsername = String(
        payload?.username || payload?.Username || payload?.UserName || payload?.userName || payload?.referenceId || ''
      ).trim();
      const saveBody = {
        name: String(payload?.name || payload?.Name || '').trim(),
        username: resolvedUsername,
        email: String(payload?.email || payload?.Email || '').trim(),
        panNo: String(payload?.panNo || payload?.PanNo || '').trim(),
        address: String(payload?.address || payload?.Address || '').trim(),
      };

      const postRes = await this.#apiRequest('/api/v1/customer-save', 'POST', saveBody);
      const normalized = this.#normalizeResult(postRes);

      if (normalized && !normalized.Error) {
        if (typeof normalized === 'number' || (typeof normalized === 'string' && /^\d+$/.test(normalized.trim()))) {
          return {
            Id: Number(normalized),
            Name: saveBody.name,
            Username: saveBody.username,
            Email: saveBody.email,
            PanNo: saveBody.panNo,
            Address: saveBody.address,
          };
        }
        if (typeof normalized === 'object' && (normalized.Id != null || normalized.id != null)) {
          return normalized;
        }
        // Re-query list to get the newly created Nepurix customer record with Id
        try {
          const listAfter = await this.customer.list();
          const verified = findInList(listAfter);
          if (verified) return verified;
        } catch (_) {}
        return {
          ...(typeof normalized === 'object' ? normalized : {}),
          Name: saveBody.name,
          Username: saveBody.username,
          Email: saveBody.email,
          PanNo: saveBody.panNo,
          Address: saveBody.address,
          _createdWithoutId: true,
        };
      }

      return {
        Error: normalized?.Error || postRes?.Error || 'Nepurix customer-save failed',
        Status: postRes?.Status || normalized?.Status || null,
        Data: postRes?.Data || normalized?.Data || null,
      };
    },
    get: async (id) => {
      const res = await this.#apiRequest(`/api/v1/customer?id=${id}`, 'GET');
      return this.#normalizeResult(res);
    },
    update: async (idOrQuery, payload, method = 'POST') => {
      const m = String(method || 'POST').toUpperCase();
      if (idOrQuery && typeof idOrQuery === 'object') {
        const uname = String(idOrQuery.username || '').trim();
        const cid = idOrQuery.id != null ? String(idOrQuery.id).trim() : '';
        if (uname) {
          try {
            const res = await this.#apiRequest(`/api/v1/customer?username=${encodeURIComponent(uname)}`, m, payload);
            const norm = this.#normalizeResult(res);
            if (!norm?.Error) return norm;
          } catch (err) {
            if (!cid) throw err;
          }
        }
        if (cid) {
          const res = await this.#apiRequest(`/api/v1/customer?id=${encodeURIComponent(cid)}`, m, payload);
          return this.#normalizeResult(res);
        }
        throw new Error('Customer username or id is required');
      }
      const res = await this.#apiRequest(`/api/v1/customer?id=${encodeURIComponent(idOrQuery)}`, m, payload);
      return this.#normalizeResult(res);
    },
    delete: async (id) => {
      const res = await this.#apiRequest(`/api/v1/customer?id=${id}`, 'DELETE');
      return this.#normalizeResult(res);
    },
  };

  item = {
    list: async () => {
      const res = await this.#apiRequest('/api/v1/item', 'GET');
      return this.#normalizeResult(res, []);
    },
    create: async (payload) => {
      const nepurixPayload = {
        Name: payload.Name || payload.name,
        Code: payload.ReferenceId || payload.referenceId || payload.Code || payload.code || "",
        Unit: payload.Unit || payload.unit || 'Pcs',
        ItemGroup: 'Internet'
      };
      if (nepurixPayload.Unit === 'Psc') {
        nepurixPayload.Unit = 'Pcs';
      }
      const res = await this.#apiRequest('/api/v1/item', 'POST', nepurixPayload);
      return this.#normalizeResult(res);
    },
    get: async (id) => {
      const res = await this.#apiRequest(`/api/v1/item?id=${id}`, 'GET');
      return this.#normalizeResult(res);
    },
    update: async (id, payload) => {
      const res = await this.#apiRequest(`/api/v1/item?id=${id}`, 'PUT', payload);
      return this.#normalizeResult(res);
    },
    delete: async (id) => {
      const res = await this.#apiRequest(`/api/v1/item?id=${id}`, 'DELETE');
      return this.#normalizeResult(res);
    },
  };

  itemBatch = {
    list: async (itemId) => {
      const q = itemId !== undefined && itemId !== null && String(itemId).trim() !== ''
        ? `?itemid=${encodeURIComponent(String(itemId).trim())}`
        : '';
      const res = await this.#apiRequest(`/api/v1/item-batch${q}`, 'GET');
      return this.#normalizeResult(res, []);
    },
  };

  paymentMode = {
    list: async () => {
      const res = await this.#apiRequest('/api/v1/payment-mode', 'GET');
      return this.#normalizeResult(res, []);
    },
  };

  package = {
    list: async () => {
      const res = await this.#apiRequest('/api/v1/package', 'GET');
      return this.#normalizeResult(res, []);
    },
    create: async (payload) => {
      const res = await this.#apiRequest('/api/v1/package', 'POST', payload);
      return this.#normalizeResult(res);
    },
    get: async (id) => {
      const res = await this.#apiRequest(`/api/v1/package?id=${id}`, 'GET');
      return this.#normalizeResult(res);
    },
    update: async (id, payload) => {
      const res = await this.#apiRequest(`/api/v1/package?id=${id}`, 'PUT', payload);
      return this.#normalizeResult(res);
    },
    delete: async (id) => {
      const res = await this.#apiRequest(`/api/v1/package?id=${id}`, 'DELETE');
      return this.#normalizeResult(res);
    },
  };

  tax = {
    list: async () => {
      const res = await this.#apiRequest('/api/v1/tax', 'GET');
      return this.#normalizeResult(res, []);
    },
  };

  fintagCategory = {
    list: async () => {
      const res = await this.#apiRequest('/api/v1/fintag-category', 'GET');
      return this.#normalizeResult(res, []);
    },
  };

  fintag = {
    list: async (category = '') => {
      const path = category
        ? `/api/v1/fintag?category=${encodeURIComponent(String(category))}`
        : '/api/v1/fintag';
      const res = await this.#apiRequest(path, 'GET');
      return this.#normalizeResult(res, []);
    },
  };

  sales = {
    list: async () => {
      const res = await this.#apiRequest('/api/v1/sales-invoices', 'GET');
      return this.#normalizeResult(res, []);
    },
    create: async (payload) => {
      const res = await this.#apiRequest('/api/v1/sales-invoices', 'POST', payload);
      return this.#normalizeResult(res);
    },
    get: async (id) => {
      const res = await this.#apiRequest(`/api/v1/sales-invoices-print?invoiceId=${id}`, 'GET');
      return this.#normalizeResult(res);
    },
    update: async (id, payload) => {
      const res = await this.#apiRequest(`/api/v1/sales-invoices?id=${id}`, 'PUT', payload);
      return this.#normalizeResult(res);
    },
  };

  async requestRaw(method = 'PUT', path = '/api/v1/sales-invoices', payload = null) {
    const cleanPath = String(path || '').startsWith('/') ? String(path) : `/${String(path || '')}`;
    return this.#apiRequest(cleanPath, String(method || 'PUT').toUpperCase(), payload);
  }
}

module.exports = { NepurixClient };
