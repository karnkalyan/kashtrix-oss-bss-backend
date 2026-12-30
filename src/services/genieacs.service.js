const axios = require('axios');
const { SERVICE_CODES } = require('../lib/serviceConstants');

class GenieACSClient {
    constructor(config) {
        if (!config.baseUrl) {
            throw new Error('ACS baseUrl is required');
        }

        this.config = config;
        this.baseURL = config.baseUrl;
        this.username = config.username;
        this.password = config.password;

        // Create axios instance
        const axiosConfig = {
            baseURL: this.baseURL,
            headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json'
            },
            timeout: 60000
        };

        // Only add auth if username and password are provided
        if (this.username && this.password) {
            axiosConfig.auth = {
                username: this.username,
                password: this.password
            };
        }

        this.client = axios.create(axiosConfig);
    }

    /**
     * Create a GenieACS client instance for an ISP
     */
    static async create(reqOrIspId, prisma) {
        const ispId = typeof reqOrIspId === 'object' ? reqOrIspId.ispId : reqOrIspId;
        try {
            const ispService = await prisma.iSPService.findFirst({
                where: {
                    ispId: ispId,
                    service: { code: SERVICE_CODES.GENIEACS },
                    isDeleted: false,
                    isActive: true
                },
                include: {
                    service: true
                }
            });

            if (!ispService) {
                throw new Error('ACS service not configured for this ISP');
            }

            // Extract credentials
            const credentials = {};
            const serviceCredentials = await prisma.serviceCredential.findMany({
                where: { ispServiceId: ispService.id, isActive: true, isDeleted: false }
            });
            serviceCredentials.forEach(cred => {
                credentials[cred.key] = cred.value;
            });

            // Get base URL
            const baseUrl = ispService.baseUrl || credentials.base_url;

            if (!baseUrl) {
                throw new Error('ACS base URL is required');
            }

            const config = {
                baseUrl: baseUrl,
                username: credentials.username,
                password: credentials.password
            };

            return new GenieACSClient(config);
        } catch (error) {
            console.error('Error creating GenieACS client:', error);
            throw new Error(`Failed to create ACS client: ${error.message}`);
        }
    }

    /**
     * SIMPLE TEST CONNECTION - Only basic info
     */
    async testConnection() {
        try {
            console.log(`🔍 Testing connection to: ${this.baseURL}`);

            // Get ONLY basic device info with projection
            const response = await this.client.get('/devices', {
                params: {
                    limit: 1, // Only 1 device
                    projection: '_id,_deviceId._SerialNumber,_deviceId._ProductClass,Online,_lastInform' // Basic fields only
                },
                timeout: 5000
            });

            if (!response.data || !Array.isArray(response.data)) {
                throw new Error('Invalid response from ACS');
            }

            // Format device info
            const device = response.data[0] || null;
            const deviceInfo = device ? {
                id: device._id,
                serial: device._deviceId?._SerialNumber,
                productClass: device._deviceId?._ProductClass,
                online: device.Online,
                lastInform: device._lastInform
            } : null;

            return {
                connected: true,
                message: 'Successfully connected to ACS server',
                data: {
                    serverInfo: 'ACS API is responding',
                    deviceCount: response.data.length,
                    sampleDevice: deviceInfo,
                    timestamp: new Date().toISOString()
                }
            };
        } catch (error) {
            console.error('❌ GenieACS test connection error:', error.message);

            if (error.code === 'ECONNREFUSED') {
                return {
                    connected: false,
                    message: `Cannot connect to ACS server at ${this.baseURL}`,
                    timestamp: new Date().toISOString()
                };
            } else if (error.code === 'ETIMEDOUT') {
                return {
                    connected: false,
                    message: 'Connection timeout',
                    timestamp: new Date().toISOString()
                };
            } else if (error.response?.status === 401) {
                return {
                    connected: false,
                    message: 'Authentication failed',
                    timestamp: new Date().toISOString()
                };
            }

            return {
                connected: false,
                message: error.message || 'Failed to connect',
                timestamp: new Date().toISOString()
            };
        }
    }

    /**
     * Get service status
     */
    static async getServiceStatus(ispId, prisma) {
        try {
            const ispService = await prisma.iSPService.findFirst({
                where: {
                    ispId: ispId,
                    service: { code: SERVICE_CODES.GENIEACS },
                    isDeleted: false
                }
            });

            if (!ispService) {
                return {
                    enabled: false,
                    configured: false,
                    message: 'ACS service not configured'
                };
            }

            // Check credentials
            const baseUrl = ispService.baseUrl;
            const credentials = await prisma.serviceCredential.findMany({
                where: { ispServiceId: ispService.id, isActive: true, isDeleted: false }
            });
            const usernameCred = credentials.find(c => c.key === 'username');
            const passwordCred = credentials.find(c => c.key === 'password');

            const hasBaseUrl = !!baseUrl;
            const hasUsername = !!usernameCred?.value;
            const hasPassword = !!passwordCred?.value;

            // Build config
            const config = {
                baseUrl: baseUrl,
                username: usernameCred?.value,
                password: passwordCred?.value
            };

            if (!config.baseUrl) {
                return {
                    enabled: ispService.isActive,
                    configured: false,
                    message: 'Base URL is required',
                    lastChecked: new Date().toISOString()
                };
            }

            const client = new GenieACSClient(config);
            const connectionTest = await client.testConnection();

            return {
                enabled: ispService.isActive,
                configured: hasBaseUrl,
                connected: connectionTest.connected,
                message: connectionTest.message,
                credentialsConfigured: hasUsername && hasPassword,
                lastChecked: new Date().toISOString()
            };
        } catch (error) {
            return {
                enabled: false,
                configured: false,
                error: error.message,
                lastChecked: new Date().toISOString()
            };
        }
    }

    /**
     * Get all devices - ONLY BASIC INFO
     */
    async getDevices({ query = {}, projection = "" } = {}) {
        try {
            const params = {};

            // GenieACS expects query as JSON string
            if (query && Object.keys(query).length > 0) {
                params.query = JSON.stringify(query);
            }

            if (projection) {
                params.projection = projection;
            }

            const response = await this.client.get("/devices", { params });

            if (!Array.isArray(response.data)) {
                throw new Error("Invalid response from ACS");
            }

            return response.data; // IMPORTANT: return ARRAY only

        } catch (error) {
            console.error("❌ GenieACS error:", error.response?.data || error.message);
            throw new Error(error.message || "Failed to fetch devices");
        }
    }


    /**
     * Get device by serial number - BASIC INFO ONLY
     */
    async getDeviceBySerial(serialNumber, options = {}) {
        try {
            const { projection } = options;

            // Default projection if none provided
            const defaultProjection = `
            _id,
            _deviceId,
            _lastInform,
            InternetGatewayDevice.DeviceInfo,
            InternetGatewayDevice.WANDevice,
            InternetGatewayDevice.LANDevice,
            InternetGatewayDevice.Services,
            InternetGatewayDevice.ManagementServer,
            InternetGatewayDevice.Time,
            InternetGatewayDevice.UserInterface,
            Device.DeviceInfo,
            Device.WiFi,
            Device.Ethernet,
            Device.Services,
            VirtualParameters
        `;

            const cleanProj = (projection || defaultProjection).replace(/\s+/g, '');
            const rawSerial = String(serialNumber || '').trim();
            if (!rawSerial || ['null', 'undefined', 'n/a'].includes(rawSerial.toLowerCase())) {
                throw new Error(`Device with serial ${serialNumber} not found`);
            }
            const upperSerial = rawSerial.toUpperCase();
            const lowerSerial = rawSerial.toLowerCase();
            const escaped = rawSerial.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

            // Candidates to try in priority order: exact, uppercase, lowercase, case-insensitive regex
            const candidates = [
                { "_deviceId._SerialNumber": rawSerial },
                ...(upperSerial !== rawSerial ? [{ "_deviceId._SerialNumber": upperSerial }] : []),
                ...(lowerSerial !== rawSerial ? [{ "_deviceId._SerialNumber": lowerSerial }] : []),
                { "_deviceId._SerialNumber": { "$regex": `^${escaped}$`, "$options": "i" } },
                { "_id": rawSerial },
                ...(upperSerial !== rawSerial ? [{ "_id": upperSerial }] : []),
                ...(lowerSerial !== rawSerial ? [{ "_id": lowerSerial }] : []),
                { "_id": { "$regex": `^.*${escaped}.*$`, "$options": "i" } }
            ];

            let device = null;
            for (const query of candidates) {
                try {
                    const response = await this.client.get('/devices', {
                        params: {
                            query: JSON.stringify(query),
                            limit: 1,
                            projection: cleanProj
                        }
                    });
                    if (response.data && Array.isArray(response.data) && response.data.length > 0) {
                        device = response.data[0];
                        break;
                    }
                } catch (err) {
                    // Try next candidate
                }
            }

            if (!device) {
                throw new Error(`Device with serial ${serialNumber} not found`);
            }

            // If this is a simple request (no projection parameter or specific flag), return essential info
            if (!projection) {
                return {
                    id: device._id,
                    serial: device._deviceId?._SerialNumber,
                    productClass: device._deviceId?._ProductClass,
                    oui: device._deviceId?._OUI,
                    online: device.Online,
                    lastInform: device._lastInform,
                    manufacturer: device._deviceId?._Manufacturer,
                    modelName: device._deviceId?._ModelName
                };
            }

            // Otherwise return full device data
            return device;

        } catch (error) {
            throw new Error(`Failed to get device: ${error.message}`);
        }
    }

    /**
     * Get device status - Only essential parameters
     */
    async getDeviceStatus(serialNumber) {
        try {
            const device = await this.getDeviceBySerial(serialNumber);

            const deviceId = device.id;

            // Get only critical parameters
            const paramsResponse = await this.client.get(`/devices/${deviceId}/parameters`, {
                params: {
                    parameterNames: [
                        'InternetGatewayDevice.DeviceInfo.SoftwareVersion',
                        'InternetGatewayDevice.DeviceInfo.HardwareVersion',
                        'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.ExternalIPAddress',
                        'InternetGatewayDevice.LANDevice.1.LANEthernetInterfaceConfig.1.MACAddress',
                        'VirtualParameters.SignalStrength',
                        'VirtualParameters.Temperature'
                    ]
                }
            });

            const parameters = paramsResponse.data || {};

            return {
                serial: serialNumber,
                deviceId: deviceId,
                online: device.online,
                lastInform: device.lastInform,
                firmware: parameters['InternetGatewayDevice.DeviceInfo.SoftwareVersion'] || 'Unknown',
                hardware: parameters['InternetGatewayDevice.DeviceInfo.HardwareVersion'] || 'Unknown',
                ipAddress: parameters['InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.ExternalIPAddress'] || 'N/A',
                macAddress: parameters['InternetGatewayDevice.LANDevice.1.LANEthernetInterfaceConfig.1.MACAddress'] || 'N/A',
                signalStrength: parameters['VirtualParameters.SignalStrength'] || 'N/A',
                temperature: parameters['VirtualParameters.Temperature'] || 'N/A'
            };
        } catch (error) {
            throw new Error(`Failed to get device status: ${error.message}`);
        }
    }

    /**
     * Get device full details (when needed)
     */
    async getDeviceDetails(serialNumber) {
        try {
            const query = {
                "_deviceId._SerialNumber": serialNumber
            };

            const response = await this.client.get('/devices', {
                params: {
                    query: JSON.stringify(query),
                    limit: 1
                }
            });

            if (!response.data || response.data.length === 0) {
                throw new Error(`Device not found: ${serialNumber}`);
            }

            return response.data[0];
        } catch (error) {
            throw new Error(`Failed to get device details: ${error.message}`);
        }
    }

    /**
     * Create task on device
     */
    async createTask(serialNumber, task) {
        try {
            const device = await this.getDeviceBySerial(serialNumber);

            // DEBUG: Check what device data is actually returning
            // console.log("DEBUG: Found Device Object:", device);

            if (!device || !device.id) {
                throw new Error(`Device with serial ${serialNumber} not found in ACS`);
            }

            // IMPORTANT: Ensure deviceId is URL encoded
            const deviceId = encodeURIComponent(device.id);
            console.log("Task", task);

            console.log("Device ID", deviceId);
            // Try the standard tasks endpoint
            const response = await this.client.post(`/devices/${deviceId}/tasks?timeout=3000&connection_request=true`, task);

            console.log("Response Status", response.status);
            console.log("Response Status Text", response.statusText);
            if (response.status !== 202) {
                return {
                    status: "success",
                    taskId: response.data._id,
                    message: "Task created successfully",
                    timestamp: new Date().toISOString()
                };
            } else {
                return {
                    status: "error",
                    taskId: response.data._id,
                    message: "Task faulted",
                    timestamp: new Date().toISOString()
                };
            }


            // return {
            //     taskId: response.data._id,
            //     message: "Task created successfully",
            //     timestamp: new Date().toISOString()
            // };
        } catch (error) {
            // Log the full error to see if it's an Axios error with a response
            if (error.response) {
                console.error("GenieACS API Error Response:", error.response.data);
            }
            throw new Error(`Failed to create task: ${error.message}`);
        }
    }


    async getDeviceURIId(serialNumber) {
        try {
            const device = await this.getDeviceBySerial(serialNumber);
            if (!device || !device.id) {
                throw new Error(`Device with serial ${serialNumber} not found in ACS`);
            }

            const deviceId = encodeURIComponent(device.id);
            const responseURI = `/devices/${deviceId}/tasks?timeout=3000&connection_request=true`;
            console.log("Response", responseURI);
            return {
                deviceId: responseURI,
                device: deviceId,
                message: "Task URI created successfully",
                timestamp: new Date().toISOString()
            };
        } catch (error) {
            if (error.response) {
                console.error("GenieACS API Error Response:", error.response.data);
            }
            throw new Error(`Failed to create task: ${error.message}`);
        }
    }

    // Task methods
    async refreshObject(serialNumber, objectName) {
        const task = {
            name: "refreshObject",
            objectName: objectName
        };
        return this.createTask(serialNumber, task);
    }

    // Create a new WANConnectionDevice (dynamic)
    async createWANConnection(serialNumber) {
        const task = {
            name: "addObject",
            objectName: "InternetGatewayDevice.WANDevice.1.WANConnectionDevice"
        };
        // Returns the new instance path, e.g., WANConnectionDevice.3
        const result = await this.createTask(serialNumber, task);
        const instance = result?.instance; // depends on ACS implementation
        if (!instance) throw new Error("Failed to create WANConnectionDevice");
        return instance;
    }

    // Create PPPoE connection dynamically
    async createPPPoEConnection(serialNumber, wanConnInstance, username, password, vlan = 200) {
        // 1. Add PPP instance under the dynamic WANConnectionDevice
        const addPPPTask = {
            name: "addObject",
            objectName: `${wanConnInstance}.WANPPPConnection`
        };
        const pppResult = await this.createTask(serialNumber, addPPPTask);
        const pppInstance = pppResult?.instance;
        if (!pppInstance) throw new Error("Failed to create WANPPPConnection");

        // 2. Set all PPP parameters dynamically
        const task = {
            name: "setParameterValues",
            parameterValues: [
                [`${pppInstance}.Username`, username, "xsd:string"],
                [`${pppInstance}.Password`, password, "xsd:string"],
                [`${pppInstance}.TransportType`, "PPPoE", "xsd:string"],
                [`${pppInstance}.X_HW_VLAN`, String(vlan), "xsd:unsignedInt"],
                [`${pppInstance}.NATEnabled`, "true", "xsd:boolean"],
                [`${pppInstance}.Enable`, "true", "xsd:boolean"],
                [`${pppInstance}.ConnectionTrigger`, "AlwaysOn", "xsd:string"],
                [`${pppInstance}.ConnectionType`, "IP_Routed", "xsd:string"]
            ]
        };
        return this.createTask(serialNumber, task);
    }


    async getWanInfo(serialNumber) {
        try {

            const device = await this.getDeviceBySerial(serialNumber, {
                projection: `
                _id,
                InternetGatewayDevice.WANDevice.1.WANConnectionDevice
            `.replace(/\s+/g, '')
            });

            const wanDevices =
                device?.InternetGatewayDevice?.WANDevice?.["1"]?.WANConnectionDevice;

            if (!wanDevices) {
                return {
                    totalWan: 0,
                    wanInstances: [],
                    wanList: []
                };
            }

            const wanInstances = Object.keys(wanDevices)
                .map(Number)
                .filter(n => !isNaN(n))
                .sort((a, b) => a - b);

            return {
                totalWan: wanInstances.length,
                wanInstances,
                wanList: wanInstances.map(w => ({
                    wanInstance: w
                }))
            };

        } catch (error) {
            throw new Error(`Failed to get WAN info: ${error.message}`);
        }
    }


    // Working wan ppp connection dump test
    // async createDumpWanPPP(serialNumber, username, password, vlan) {

    //     const wanIntance = await this.getWanInfo(serialNumber);

    //     console.log("Wan Intance", wanIntance);

    //     const newwanIntance = wanIntance.totalWan + 1;

    //     console.log("Wan Instance", newwanIntance);

    //     const addPPPTask = {
    //         name: "addObject",
    //         objectName: `InternetGatewayDevice.WANDevice.1.WANConnectionDevice`
    //     };
    //     const pppResult = await this.createTask(serialNumber, addPPPTask);
    //     console.log("PPP Result", pppResult);
    //     console.log("PPP Result Instance", pppResult.instance);
    //     if (!pppResult) throw new Error("Failed to create WANPPPConnection");


    //     console.log(`PPP Instance: ${pppResult}`);


    //     const addWanPPPConnection = {
    //         name: "addObject",
    //         objectName: `InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${newwanIntance}.WANPPPConnection`
    //     }

    //     const wanPPPConnectionResult = await this.createTask(serialNumber, addWanPPPConnection);

    //     console.log(`WAN PPP Connection Instance: ${wanPPPConnectionResult}`);



    //     const refreshTask = {
    //         name: "refreshObject",
    //         objectName: `InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${newwanIntance}.X_CT-COM_WANGponLinkConfig`
    //     }

    //     const refreshResult = await this.createTask(serialNumber, refreshTask);

    //     console.log("Refreshed WANPPPConnection", refreshResult);

    //     // 2. Set all PPP parameters dynamically
    //     const vlanTask = {
    //         name: "setParameterValues",
    //         parameterValues: [
    //             [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${newwanIntance}.X_CT-COM_WANGponLinkConfig.Mode`, 2, "xsd:unsignedInt"],
    //             [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${newwanIntance}.X_CT-COM_WANGponLinkConfig.VLANIDMark`, vlan, "xsd:unsignedInt"],
    //             [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${newwanIntance}.X_CT-COM_WANGponLinkConfig.802-1pMark`, 0, "xsd:unsignedInt"],
    //         ]
    //     };
    //     const vlanTaskResult = await this.createTask(serialNumber, vlanTask);
    //     console.log("VLAN Task Result", vlanTaskResult);




    //     const wanConnectionTask = {
    //         name: "setParameterValues",
    //         parameterValues: [
    //             [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${newwanIntance}.WANPPPConnection.1.ConnectionType`, "IP_Routed", "xsd:string"],
    //             [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${newwanIntance}.WANPPPConnection.1.Username`, username, "xsd:string"],
    //             [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${newwanIntance}.WANPPPConnection.1.Password`, password, "xsd:string"],
    //         ]
    //     };
    //     const wanConnectionTaskResult = await this.createTask(serialNumber, wanConnectionTask);
    //     console.log("WAN Connection Task Result", wanConnectionTaskResult);



    //     const serviceTask = {
    //         name: "setParameterValues",
    //         parameterValues: [
    //             [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${newwanIntance}.WANPPPConnection.1.X_D0542D_ServiceList`, "INTERNET", "xsd:string"],
    //             [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${newwanIntance}.WANPPPConnection.1.X_ALU-COM_IPv6PrefixDelegationEnabled`, 0, "xsd:unsignedInt"],
    //         ]
    //     };
    //     const serviceTaskResult = await this.createTask(serialNumber, serviceTask);
    //     console.log("Service Task Result", serviceTaskResult);


    //     const enablewanTask = {
    //         name: "setParameterValues",
    //         parameterValues: [
    //             [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${newwanIntance}.WANPPPConnection.1.Enable`, "true", "xsd:boolean"],
    //         ]
    //     };
    //     const enablewanTaskResult = await this.createTask(serialNumber, enablewanTask);
    //     console.log("Enable WAN Task Result", enablewanTaskResult);

    //     return {
    //         pppResult,
    //         wanPPPConnectionResult,
    //         refreshResult,
    //         vlanTaskResult,
    //         wanConnectionTaskResult,
    //         serviceTaskResult,
    //         enablewanTaskResult,
    //     }

    // }



    async createWANIPConnection(serialNumber, staticConfig, vlanId, type) {
        const taskResponse = {
            success: true,
            errors: []
        };

        try {
            // 1. Add the WANConnectionDevice
            const addDeviceTask = {
                name: "addObject",
                objectName: `InternetGatewayDevice.WANDevice.1.WANConnectionDevice`
            };

            const addDeviceResult = await this.createTask(serialNumber, addDeviceTask);

            if (addDeviceResult.status !== 'success') {
                throw new Error(`Step addWanDevice failed: ${addDeviceResult.message}`);
            }

            // Get the instance ID
            const deviceInstance = addDeviceResult.instance || (await this.getWanInfo(serialNumber)).totalWan;

            // 2. ROUTE TO CORRECT FUNCTION (Fixed Comparison and Added Await)
            let finalStatus;
            if (type === 'ppp') {
                console.log("Type", type)
                finalStatus = await this.createwanPPP(serialNumber, vlanId, deviceInstance, staticConfig);
            } else {
                console.log("Type 2", type)
                finalStatus = await this.createwanip(serialNumber, vlanId, deviceInstance, staticConfig);
            }

            taskResponse.message = finalStatus;

        } catch (err) {
            taskResponse.success = false;
            taskResponse.errors.push({
                step: 'exception',
                message: err.message
            });
        }

        return taskResponse;
    }



    async createwanip(serialNumber, vlanId, deviceInstance, staticConfig) {

        const {
            dnsServers,
            addressingType,
            externalIp,
            subnet,
            gateway,
            serviceType,
            isNat,
            isDNS,
            vlanEnabled,
            ipMode,
        } = staticConfig;

        const toBool = (v, def = false) => {
            if (v === undefined || v === null || v === '') return def;
            if (typeof v === 'boolean') return v;
            return String(v).toLowerCase() === 'true' || String(v) === '1';
        };
        const natBool = toBool(isNat, true);
        const dnsBool = toBool(isDNS, true);
        const isVlanOn = vlanEnabled !== undefined ? toBool(vlanEnabled, false) : Boolean(vlanId && Number(vlanId) > 0);
        const effectiveVlan = isVlanOn && vlanId ? Number(vlanId) : 0;

        const addIPTask = {
            name: "addObject",
            objectName: `InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${deviceInstance}.WANIPConnection`
        };

        const ipResult = await this.createTask(serialNumber, addIPTask);

        if (ipResult.status !== 'success') {
            throw new Error(`Step addWanIPConnection failed: ${ipResult.message}`);
        }

        const pVals = [
            [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${deviceInstance}.WANIPConnection.1.ConnectionType`, "IP_Routed", "xsd:string"],
            [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${deviceInstance}.WANIPConnection.1.AddressingType`, addressingType || "DHCP", "xsd:string"],
            [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${deviceInstance}.WANIPConnection.1.DNSEnabled`, dnsBool, "xsd:boolean"],
            [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${deviceInstance}.WANIPConnection.1.NATEnabled`, natBool, "xsd:boolean"],
        ];

        if (dnsServers && String(dnsServers).trim()) {
            pVals.push([`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${deviceInstance}.WANIPConnection.1.DNSServers`, String(dnsServers).trim(), "xsd:string"]);
        }

        if (addressingType === 'Static') {
            pVals.push([`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${deviceInstance}.WANIPConnection.1.ExternalIPAddress`, externalIp || "", "xsd:string"]);
            pVals.push([`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${deviceInstance}.WANIPConnection.1.SubnetMask`, subnet || "", "xsd:string"]);
            pVals.push([`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${deviceInstance}.WANIPConnection.1.DefaultGateway`, gateway || "", "xsd:string"]);
        }

        const basicParam = {
            name: "setParameterValues",
            parameterValues: pVals
        };

        await this.createTask(serialNumber, basicParam);

        // Set X_CT-COM_IPMode (1=IPv4, 2=IPv6, 3=IPv4/IPv6) if specified
        const parsedIpMode = ipMode !== undefined && ipMode !== null && ipMode !== '' ? parseInt(ipMode, 10) : NaN;
        if ([1, 2, 3].includes(parsedIpMode)) {
            await this.createTask(serialNumber, {
                name: "setParameterValues",
                parameterValues: [
                    [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${deviceInstance}.WANIPConnection.1.X_CT-COM_IPMode`, parsedIpMode, "xsd:unsignedInt"],
                ]
            }).catch((err) => console.warn('[GENIEACS] X_CT-COM_IPMode set skipped:', err?.message));
        }

        const vlanPayload = `${deviceInstance}|${effectiveVlan}|0|${serviceType || 'INTERNET'}|ip`;
        const vlanParams = {
            name: "setParameterValues",
            parameterValues: [
                [`VirtualParameters.Wan_provision`, vlanPayload, "xsd:string"],
            ]
        };

        await this.createTask(serialNumber, vlanParams);

        if (!isVlanOn) {
            await this.createTask(serialNumber, {
                name: "setParameterValues",
                parameterValues: [
                    [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${deviceInstance}.X_CT-COM_WANEponLinkConfig.Mode`, 1, "xsd:unsignedInt"],
                ]
            }).catch(() => {});
        }

        const enableWAN = {
            name: "setParameterValues",
            parameterValues: [
                [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${deviceInstance}.WANIPConnection.1.Enable`, true, "xsd:boolean"]
            ]
        };

        const enableWanResult = await this.createTask(serialNumber, enableWAN);

        if (enableWanResult.status !== 'success') {
            return 'Failed to enable New WAN IP Connection';
        }
        return isVlanOn
            ? `Successfully Created WAN IP Connection for VLAN ${effectiveVlan}`
            : `Successfully Created WAN IP Connection (Untagged / No VLAN)`;
    }



    async createwanPPP(serialNumber, vlanId, deviceInstance, staticConfig) {
        const { username, password, serviceType, isNat, vlanEnabled, ipMode } = staticConfig;

        const toBool = (v, def = false) => {
            if (v === undefined || v === null || v === '') return def;
            if (typeof v === 'boolean') return v;
            return String(v).toLowerCase() === 'true' || String(v) === '1';
        };
        const natBool = toBool(isNat, true);
        const isVlanOn = vlanEnabled !== undefined ? toBool(vlanEnabled, false) : Boolean(vlanId && Number(vlanId) > 0);
        const effectiveVlan = isVlanOn && vlanId ? Number(vlanId) : 0;

        // 1. Add the PPP Object
        const addPPPTask = {
            name: "addObject",
            objectName: `InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${deviceInstance}.WANPPPConnection`
        };
        const pppResult = await this.createTask(serialNumber, addPPPTask);
        if (pppResult.status !== 'success') {
            throw new Error(`Step addWanPPPConnection failed: ${pppResult.message}`);
        }

        // 2. Set PPP Specific Params
        const basicParam = {
            name: "setParameterValues",
            parameterValues: [
                [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${deviceInstance}.WANPPPConnection.1.ConnectionType`, "IP_Routed", "xsd:string"],
                [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${deviceInstance}.WANPPPConnection.1.Username`, username, "xsd:string"],
                [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${deviceInstance}.WANPPPConnection.1.Password`, password, "xsd:string"],
                [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${deviceInstance}.WANPPPConnection.1.NATEnabled`, natBool, "xsd:boolean"],
            ]
        };
        await this.createTask(serialNumber, basicParam);

        // 2b. Set X_CT-COM_IPMode (1=IPv4, 2=IPv6, 3=IPv4/IPv6) if specified
        const parsedIpMode = ipMode !== undefined && ipMode !== null && ipMode !== '' ? parseInt(ipMode, 10) : NaN;
        if ([1, 2, 3].includes(parsedIpMode)) {
            await this.createTask(serialNumber, {
                name: "setParameterValues",
                parameterValues: [
                    [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${deviceInstance}.WANPPPConnection.1.X_CT-COM_IPMode`, parsedIpMode, "xsd:unsignedInt"],
                ]
            }).catch((err) => console.warn('[GENIEACS] X_CT-COM_IPMode set skipped:', err?.message));
        }

        // 3. Set Virtual Parameter for VLAN / Service List
        const vlanPayload = `${deviceInstance}|${effectiveVlan}|0|${serviceType || 'INTERNET'}|ppp`;
        const vlanParams = {
            name: "setParameterValues",
            parameterValues: [
                [`VirtualParameters.Wan_provision`, vlanPayload, "xsd:string"],
            ]
        };
        await this.createTask(serialNumber, vlanParams);

        if (!isVlanOn) {
            await this.createTask(serialNumber, {
                name: "setParameterValues",
                parameterValues: [
                    [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${deviceInstance}.X_CT-COM_WANEponLinkConfig.Mode`, 1, "xsd:unsignedInt"],
                ]
            }).catch(() => {});
        }

        // 4. Enable
        const enableWAN = {
            name: "setParameterValues",
            parameterValues: [
                [
                    "InternetGatewayDevice.WANDevice.1.WANConnectionDevice." + deviceInstance + ".WANPPPConnection.1.Enable",
                    true,
                    "xsd:boolean"
                ]
            ]
        };
        const enableWanResult = await this.createTask(serialNumber, enableWAN);

        if (enableWanResult.status !== 'success') return "Failed";
        return isVlanOn
            ? `Successfully created WAN PPP profile for VLAN ${effectiveVlan}`
            : `Successfully created WAN PPP profile (Untagged / No VLAN)`;
    }


    async updateWANConnection(serialNumber, wanId, type, vlanId, serviceType, staticConfig) {
        const taskResponse = {
            success: true,
            errors: []
        };

        try {
            const toBool = (v, def = false) => {
                if (v === undefined || v === null || v === '') return def;
                if (typeof v === 'boolean') return v;
                return String(v).toLowerCase() === 'true' || String(v) === '1';
            };
            const isVlanOn = staticConfig?.vlanEnabled !== undefined
                ? toBool(staticConfig.vlanEnabled, false)
                : Boolean(vlanId && Number(vlanId) > 0);
            const effectiveVlan = isVlanOn && vlanId ? Number(vlanId) : 0;

            // Update VLAN / ServiceList using virtual parameter Wan_provision
            // format: ${wanId}|${vlanId}|0|${serviceType}|${type}
            const vlanPayload = `${wanId}|${effectiveVlan}|0|${serviceType || 'INTERNET'}|${type}`;
            const vlanParams = {
                name: "setParameterValues",
                parameterValues: [
                    [`VirtualParameters.Wan_provision`, vlanPayload, "xsd:string"],
                ]
            };
            const vlanResult = await this.createTask(serialNumber, vlanParams);
            if (vlanResult.status !== 'success') {
                taskResponse.errors.push({ step: 'vlan_provision', message: vlanResult.message });
            }

            if (!isVlanOn) {
                await this.createTask(serialNumber, {
                    name: "setParameterValues",
                    parameterValues: [
                        [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${wanId}.X_CT-COM_WANEponLinkConfig.Mode`, 1, "xsd:unsignedInt"],
                    ]
                }).catch(() => {});
            }

            // Update specific connection parameters
            let basicParam;
            const connObjName = type === 'ppp' ? 'WANPPPConnection' : 'WANIPConnection';
            if (type === 'ppp') {
                const { username, password, isNat } = staticConfig;
                const pVals = [
                    [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${wanId}.WANPPPConnection.1.Username`, username, "xsd:string"],
                    [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${wanId}.WANPPPConnection.1.NATEnabled`, toBool(isNat, true), "xsd:boolean"],
                ];
                if (password !== undefined && password !== null && String(password) !== '') {
                    pVals.push([`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${wanId}.WANPPPConnection.1.Password`, String(password), "xsd:string"]);
                }
                basicParam = {
                    name: "setParameterValues",
                    parameterValues: pVals
                };
            } else {
                const { dnsServers, addressingType, externalIp, subnet, gateway, isNat, isDNS } = staticConfig;
                const pVals = [
                    [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${wanId}.WANIPConnection.1.AddressingType`, addressingType || "DHCP", "xsd:string"],
                    [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${wanId}.WANIPConnection.1.DNSEnabled`, toBool(isDNS, true), "xsd:boolean"],
                    [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${wanId}.WANIPConnection.1.NATEnabled`, toBool(isNat, true), "xsd:boolean"],
                ];

                if (dnsServers !== undefined && String(dnsServers).trim() !== '') {
                    pVals.push([`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${wanId}.WANIPConnection.1.DNSServers`, String(dnsServers).trim(), "xsd:string"]);
                }

                if (addressingType === 'Static') {
                    pVals.push([`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${wanId}.WANIPConnection.1.ExternalIPAddress`, externalIp || "", "xsd:string"]);
                    pVals.push([`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${wanId}.WANIPConnection.1.SubnetMask`, subnet || "", "xsd:string"]);
                    pVals.push([`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${wanId}.WANIPConnection.1.DefaultGateway`, gateway || "", "xsd:string"]);
                }

                basicParam = {
                    name: "setParameterValues",
                    parameterValues: pVals
                };
            }

            const configResult = await this.createTask(serialNumber, basicParam);
            if (configResult.status !== 'success') {
                taskResponse.success = false;
                taskResponse.errors.push({ step: 'config_update', message: configResult.message });
                throw new Error(`Failed to configure connection parameters: ${configResult.message}`);
            }

            // Update X_CT-COM_IPMode (1=IPv4, 2=IPv6, 3=IPv4/IPv6) if provided
            const parsedIpMode = staticConfig?.ipMode !== undefined && staticConfig?.ipMode !== null && staticConfig?.ipMode !== ''
                ? parseInt(staticConfig.ipMode, 10)
                : NaN;
            if ([1, 2, 3].includes(parsedIpMode)) {
                await this.createTask(serialNumber, {
                    name: "setParameterValues",
                    parameterValues: [
                        [`InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${wanId}.${connObjName}.1.X_CT-COM_IPMode`, parsedIpMode, "xsd:unsignedInt"],
                    ]
                }).catch((err) => {
                    taskResponse.errors.push({ step: 'ip_mode', message: err?.message });
                });
            }

            taskResponse.message = "Successfully updated WAN Connection";
        } catch (err) {
            taskResponse.success = false;
            taskResponse.errors.push({
                step: 'exception',
                message: err.message
            });
        }

        return taskResponse;
    }


    async deleteWanConnection(serialNumber, wanId) {
        const addPPPTask = {
            name: "deleteObject",
            objectName: `InternetGatewayDevice.WANDevice.1.WANConnectionDevice.${wanId}`,
        };
        const wanDeleteResponse = await this.createTask(serialNumber, addPPPTask);

        if (wanDeleteResponse.status !== 'success') {
            return 'failed to Delete Wan Connection'
        } else {
            return `Successfully Deleted WAN Connection`
        }

    }


    async enableDisableWifiSSID(serialNumber, ssidIndex, operation) {
        const boolVal = operation === true || operation === 'true' || operation === 1 || operation === '1';
        const task = {
            name: "setParameterValues",
            parameterValues: [
                [`InternetGatewayDevice.LANDevice.1.WLANConfiguration.${ssidIndex}.Enable`, boolVal, "xsd:boolean"]
            ]
        };
        const response = await this.createTask(serialNumber, task);

        if (response.status !== 'success') {
            return `Failed to proceed operations`;
        } else {
            return `Operation has been successful`;
        }
    }

    async setSSIDBroadcast(serialNumber, ssidIndex, enabled) {
        const boolVal = enabled === true || enabled === 'true' || enabled === 1 || enabled === '1';
        const task = {
            name: "setParameterValues",
            parameterValues: [
                [`InternetGatewayDevice.LANDevice.1.WLANConfiguration.${ssidIndex}.SSIDAdvertisementEnabled`, boolVal, "xsd:boolean"]
            ]
        };
        const response = await this.createTask(serialNumber, task);

        if (response.status !== 'success') {
            return `Failed to proceed broadcast operations`;
        } else {
            return `Broadcast operation has been successful`;
        }
    }

    async configureWiFi(serialNumber, ssid, password) {
        const task = {
            name: "setParameterValues",
            parameterValues: [
                ["InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.KeyPassphrase", password, "xsd:string"],
                ["InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID", ssid, "xsd:string"]
            ]
        };
        return this.createTask(serialNumber, task);
    }

    async updateAllSSIDpassword(serialNumber, password) {
        const task = {
            name: "setParameterValues",
            parameterValues: [
                ["VirtualParameters.Wifi_Key", password, "xsd:string"]
            ]
        };
        return this.createTask(serialNumber, task);
    }



    async updateSpecificSSID(serialNumber, ssidIndex = null, password = null, ssidName = null) {

        let payload = "";

        payload += ssidIndex ? ssidIndex : "";
        payload += "|";
        payload += password ? password : "";
        payload += "|";
        payload += ssidName ? ssidName : "";

        const task = {
            name: "setParameterValues",
            parameterValues: [
                ["VirtualParameters.Wifi_Key_Dynamic", payload, "xsd:string"]
            ]
        };

        return this.createTask(serialNumber, task);
    }


    async rebootDevice(serialNumber) {
        const task = {
            name: "reboot"
        };
        return this.createTask(serialNumber, task);
    }

    async factoryReset(serialNumber) {
        const task = {
            name: "factoryReset"
        };
        return this.createTask(serialNumber, task);
    }

    async deleteDevice(serialNumber) {
        try {
            const device = await this.getDeviceBySerial(serialNumber, { projection: '_id' });
            const deviceId = device?.id || device?._id;
            if (deviceId) {
                await this.client.delete(`/devices/${encodeURIComponent(deviceId)}`);
                return { success: true, message: `Device ${deviceId} deleted from ACS` };
            }
            return { success: false, message: 'Device not found in ACS' };
        } catch (error) {
            console.warn(`[GenieACS] Failed to delete device ${serialNumber}: ${error.message}`);
            return { success: false, message: error.message };
        }
    }

    async getDeviceTasks(serialNumber, limit = 20) {
        try {
            const device = await this.getDeviceBySerial(serialNumber);
            const deviceId = device.id;

            const response = await this.client.get(`/ devices / ${deviceId} / tasks`, {
                params: { limit: limit }
            });

            return {
                serial: serialNumber,
                tasks: response.data || [],
                total: response.data ? response.data.length : 0
            };
        } catch (error) {
            throw new Error(`Failed to get device tasks: ${error.message}`);
        }
    }

    async getConnectedClients(serialNumber) {
        try {
            const device = await this.getDeviceBySerial(serialNumber);
            const deviceId = device.id;

            const response = await this.client.get(`/ devices / ${deviceId} / parameters`, {
                params: {
                    parameterNames: [
                        'InternetGatewayDevice.LANDevice.1.Hosts.Host.*.HostName',
                        'InternetGatewayDevice.LANDevice.1.Hosts.Host.*.MACAddress',
                        'InternetGatewayDevice.LANDevice.1.Hosts.Host.*.IPAddress',
                        'InternetGatewayDevice.LANDevice.1.Hosts.Host.*.LeaseTimeRemaining'
                    ]
                }
            });

            const parameters = response.data || {};
            const clients = [];

            // Parse client data
            Object.keys(parameters).forEach(key => {
                if (key.includes('InternetGatewayDevice.LANDevice.1.Hosts.Host')) {
                    const parts = key.split('.');
                    const hostIndex = parts[6];
                    const paramType = parts[7];

                    let client = clients.find(c => c.index === hostIndex);
                    if (!client) {
                        client = { index: hostIndex };
                        clients.push(client);
                    }

                    switch (paramType) {
                        case 'HostName':
                            client.name = parameters[key];
                            break;
                        case 'MACAddress':
                            client.mac = parameters[key];
                            break;
                        case 'IPAddress':
                            client.ip = parameters[key];
                            break;
                        case 'LeaseTimeRemaining':
                            client.leaseTime = parameters[key];
                            break;
                    }
                }
            });

            return {
                serial: serialNumber,
                totalClients: clients.length,
                clients: clients
            };
        } catch (error) {
            throw new Error(`Failed to get connected clients: ${error.message}`);
        }
    }

    // ==================== GENIEACS ADMIN OPERATIONS (Provisions, Virtual Params, Presets, Files) ====================
    async getProvisions() {
        try {
            const response = await this.client.get('/provisions');
            return response.data || [];
        } catch (error) {
            if (error.response?.status === 404) return [];
            throw new Error(`Failed to get provisions: ${error.response?.status || ''} ${error.response?.statusText || error.message}`);
        }
    }

    async uploadProvision(name, scriptText) {
        try {
            const response = await this.client.put(`/provisions/${encodeURIComponent(name)}`, scriptText, {
                headers: { 'Content-Type': 'text/plain' }
            });
            return response.data;
        } catch (error) {
            throw new Error(`Failed to save provision: ${error.response?.data || error.message}`);
        }
    }

    async deleteProvision(name) {
        try {
            const response = await this.client.delete(`/provisions/${encodeURIComponent(name)}`);
            return response.data;
        } catch (error) {
            throw new Error(`Failed to delete provision: ${error.response?.data || error.message}`);
        }
    }

    async getVirtualParameters() {
        try {
            const response = await this.client.get('/virtual_parameters');
            return response.data || [];
        } catch (error) {
            if (error.response?.status === 404) return [];
            throw new Error(`Failed to get virtual parameters: ${error.response?.status || ''} ${error.response?.statusText || error.message}`);
        }
    }

    async uploadVirtualParameter(name, scriptText) {
        try {
            const response = await this.client.put(`/virtual_parameters/${encodeURIComponent(name)}`, scriptText, {
                headers: { 'Content-Type': 'text/plain' }
            });
            return response.data;
        } catch (error) {
            throw new Error(`Failed to save virtual parameter: ${error.response?.status || ''} ${error.response?.statusText || error.message}`);
        }
    }

    async deleteVirtualParameter(name) {
        try {
            const response = await this.client.delete(`/virtual_parameters/${encodeURIComponent(name)}`);
            return response.data;
        } catch (error) {
            throw new Error(`Failed to delete virtual parameter: ${error.response?.status || ''} ${error.response?.statusText || error.message}`);
        }
    }

    async getPresets() {
        try {
            const response = await this.client.get('/presets');
            return response.data || [];
        } catch (error) {
            if (error.response?.status === 404) return [];
            throw new Error(`Failed to get presets: ${error.response?.status || ''} ${error.response?.statusText || error.message}`);
        }
    }

    async uploadPreset(name, presetJson) {
        try {
            const response = await this.client.put(`/presets/${encodeURIComponent(name)}`, presetJson);
            return response.data;
        } catch (error) {
            throw new Error(`Failed to save preset: ${error.response?.data || error.message}`);
        }
    }

    async deletePreset(name) {
        try {
            const response = await this.client.delete(`/presets/${encodeURIComponent(name)}`);
            return response.data;
        } catch (error) {
            throw new Error(`Failed to delete preset: ${error.response?.data || error.message}`);
        }
    }

    async getFiles() {
        try {
            const response = await this.client.get('/files');
            return response.data || [];
        } catch (error) {
            if (error.response?.status === 404) return [];
            throw new Error(`Failed to get files: ${error.response?.status || ''} ${error.response?.statusText || error.message}`);
        }
    }

    async uploadFile(name, fileData, metadata = {}) {
        try {
            const response = await this.client.put(`/files/${encodeURIComponent(name)}`, fileData, {
                headers: {
                    'Content-Type': metadata.contentType || 'application/octet-stream',
                    'ch-options': JSON.stringify(metadata)
                }
            });
            return response.data;
        } catch (error) {
            throw new Error(`Failed to upload file: ${error.response?.data || error.message}`);
        }
    }

    async deleteFile(name) {
        try {
            const response = await this.client.delete(`/files/${encodeURIComponent(name)}`);
            return response.data;
        } catch (error) {
            throw new Error(`Failed to delete file: ${error.response?.data || error.message}`);
        }
    }
}

module.exports = { GenieACSClient };
