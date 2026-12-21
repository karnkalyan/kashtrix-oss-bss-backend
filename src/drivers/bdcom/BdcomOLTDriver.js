const SSHSession = require('../../core/ssh/SSHSession');
const TelnetSession = require('../../core/telnet/TelnetSession');
const prisma = require('../../../prisma/client');

class BdcomOLTDriver {
    constructor(device) {
        this.device = device;
        this.ssh = null;
    }

    async connect() {
        if (!this.device.sshHost) throw new Error("Missing Device Host");

        const transport = (this.device.defaultTransport || 'ssh').toLowerCase();
        console.log("Connecting as Transport ... ", transport);

        const SessionClass = transport === 'telnet' ? TelnetSession : SSHSession;

        let port;
        if (transport === 'telnet') {
            port = this.device.telnetPort || 23;
        } else {
            port = this.device.sshPort || 22;
        }

        console.log(`Using ${transport} port: ${port}`);

        this.ssh = new SessionClass({
            host: this.device.sshHost,
            port,
            username: this.device.sshUsername,
            password: this.device.sshPassword,
            enablePassword: this.device.sshEnablePassword,
            promptRegex: /([>#])\s?$/
        });

        await this.ssh.connect();
    }

    async serviceBoardType(slot = 0) {
        let serviceBoard = await prisma.serviceBoard.findFirst({
            where: { oltId: this.device.id, slot: Number(slot) || 0 },
        });

        if (!serviceBoard) {
            serviceBoard = await prisma.serviceBoard.findFirst({
                where: { oltId: this.device.id },
                orderBy: { slot: 'asc' }
            });
        }

        if (!serviceBoard) {
            return 'epon';
        }

        return String(serviceBoard.type || 'epon').toLowerCase();
    }

    async runSession(callback) {
        if (!this.ssh) throw new Error("SSH not connected");

        return this.ssh.runShellSession(async (send) => {
            await send('enable').catch(() => { });
            await send('terminal length 0').catch(() => { });
            await send('config').catch(() => { });

            try {
                return await callback(send);
            } finally {
                await send('end').catch(() => { });
            }
        });
    }

    // --- HIGH LEVEL ACTIONS ---

    async getOntInfoWithOptical() {
        return this.runSession(async (send) => {
            const serviceBoardType = await this.serviceBoardType();
            const { onuList, activeMap, inactiveMap } = await this._fetchBoardState(send, serviceBoardType);

            const interfaces = [...new Set(onuList.map(o => o.interface).filter(Boolean))];
            const opticalMap = {};
            const onuOpticalMap = {};

            for (const intf of interfaces) {
                const { optical, onuOptical } = await this._fetchInterfaceOptical(send, intf);
                opticalMap[intf.toUpperCase()] = optical;
                onuOpticalMap[intf.toUpperCase()] = onuOptical;
            }

            return onuList.map((onu) => this._buildOntRecord(onu, activeMap, inactiveMap, opticalMap, onuOpticalMap));
        });
    }

    async _fetchBoardState(send, serviceBoardType) {
        const infoCmd = `show ${serviceBoardType} onu-information`;
        const rawInfo = await send(infoCmd, 2500);
        const rawActive = await send(`show ${serviceBoardType} active-onu`, 2500);
        const rawInactive = await send(`show ${serviceBoardType} inactive-onu`, 2500);

        const onuList = this.parseOntTable(rawInfo);
        const activeMap = this.parseActiveOnu(rawActive);
        const inactiveMap = this.parseInactiveOnu(rawInactive);

        if (onuList.length === 0 && (Object.keys(activeMap).length > 0 || Object.keys(inactiveMap).length > 0)) {
            const seen = new Set();
            for (const entry of [...Object.values(activeMap), ...Object.values(inactiveMap)]) {
                const full_name = String(entry.full_name || '').toUpperCase();
                if (!full_name || seen.has(full_name)) continue;
                seen.add(full_name);
                const [interfaceName, ontIdStr] = full_name.split(':');
                onuList.push({
                    fsp: this._convertInterfaceToFSP(interfaceName),
                    interface: interfaceName,
                    full_name,
                    ont_id: parseInt(ontIdStr, 10),
                    sn: entry.mac_address || entry.sn || null,
                    mac_address: entry.mac_address || null,
                    vendor_id: null,
                    model_id: null,
                    loid: null,
                    description: null,
                    bind_type: 'static',
                    bind_details: this.parseBindType('static'),
                    status: entry.status || 'unknown',
                    dereg_reason: entry.last_dereg_reason || null
                });
            }
        }

        return { onuList, activeMap, inactiveMap };
    }

    async _fetchInterfaceOptical(send, intf) {
        const upperIntf = String(intf || '').toUpperCase();
        const emptyOptical = {
            olt: { interface: upperIntf, temperature: null, voltage: null, current: null, tx_power: null },
            onus: {}
        };
        const match = upperIntf.match(/^(EPON|GPON)(\d+)\/(\d+)$/i);
        if (!match) return { optical: emptyOptical, onuOptical: {} };

        const board = match[1].toLowerCase();
        const frame = match[2];
        const port = match[3];
        let optical = emptyOptical;
        let onuOptical = {};

        try {
            const rawOptical = await send(`show ${board} optical-transceiver-diagnosis interface ${board} ${frame}/${port}`, 3000);
            optical = this.parseOpticalPort(rawOptical);
        } catch (e) {
            console.log(`Optical fetch failed for ${intf}:`, e.message);
        }

        try {
            if (board === 'gpon') {
                const rawOnuOptical = await send(`show gpon onu-optical-transceiver-diagnosis interface gpon ${frame}/${port}`, 3500);
                onuOptical = this.parseGponOnuOpticalPort(rawOnuOptical);
            } else {
                const rawOnuCtcOptical = await send(`show ${board} onu-ctc-optical-transceiver-diagnosis interface ${board} ${frame}/${port}`, 2500);
                onuOptical = this.parseOnuCtcOpticalPort(rawOnuCtcOptical);
            }
        } catch (e) {
            console.log(`ONU optical fetch failed for ${intf}:`, e.message);
        }

        return { optical, onuOptical };
    }

    _buildOntRecord(onu, activeMap, inactiveMap, opticalMap, onuOpticalMap) {
        const key = (onu.full_name || '').toUpperCase();
        const intf = (onu.interface || '').toUpperCase();

        const active = activeMap[key] || null;
        const inactive = inactiveMap[key] || null;
        const optical = opticalMap[intf] || { olt: {}, onus: {} };
        const onuOptical = optical.onus[key] || {};
        const onuDetailOptical = (onuOpticalMap[intf] || {})[key] || {};

        let run_state = 'unknown';
        const lowerStatus = (onu.status || '').toLowerCase();
        if (['auto-configured', 'authenticated', 'registered', 'online', 'active', 'binding', 'ready'].includes(lowerStatus) || active) {
            run_state = 'online';
        } else if (['deregistered', 'lost', 'power-off', 'wire-down', 'off-line', 'offline', 'inactive'].includes(lowerStatus)) {
            run_state = 'offline';
        }

        const rx_power = onuDetailOptical.rx_power ?? onuOptical.rx_power ?? null;
        const tx_power = onuDetailOptical.tx_power ?? null;
        const temperature = onuDetailOptical.temperature ?? null;
        const voltage = onuDetailOptical.voltage ?? null;
        const current = onuDetailOptical.current ?? null;
        const olt_temperature = optical.olt?.temperature ?? null;
        const olt_voltage = optical.olt?.voltage ?? null;
        const olt_current = optical.olt?.current ?? null;
        const olt_tx_power = optical.olt?.tx_power ?? null;

        return {
            ...onu,
            control_flag: (onu.bind_type || lowerStatus === 'active' || lowerStatus === 'off-line') ? 'active' : 'inactive',
            run_state,
            config_state: run_state === 'online' ? 'normal' : 'initial',
            match_state: run_state === 'online' ? 'match' : 'initial',
            protect_side: 'no',

            oam_status: active?.oam_status || null,
            distance: active?.distance ?? null,
            rtt: active?.rtt ?? null,
            alive_time: active?.alive_time || null,
            absent_time: inactive?.absent_time || null,

            last_reg_time: active?.last_reg_time || inactive?.last_reg_time || onu.active_time || null,
            last_dereg_time: active?.last_dereg_time || inactive?.last_dereg_time || null,
            last_dereg_reason: active?.last_dereg_reason || inactive?.last_dereg_reason || onu.dereg_reason || null,

            offline_reason: run_state === 'offline'
                ? (active?.last_dereg_reason || inactive?.last_dereg_reason || onu.dereg_reason || null)
                : null,

            rx_power,
            tx_power,
            temperature,
            voltage,
            current,

            olt_temperature,
            olt_voltage,
            olt_current,
            olt_tx_power,

            optical_diagnostics: {
                rx_power,
                tx_power,
                temperature,
                voltage,
                current,
                olt_temperature,
                olt_voltage,
                olt_current,
                olt_tx_power
            }
        };
    }

    async getOntInfoBySN(serialInput) {
        const serial = (serialInput && typeof serialInput === 'object') ? serialInput.serial : serialInput;
        return this.runSession(async (send) => {
            const serviceBoardType = await this.serviceBoardType();
            const targetCandidates = this._normalizeSerialCandidates(serial);
            const { onuList, activeMap, inactiveMap } = await this._fetchBoardState(send, serviceBoardType);

            const onu = onuList.find(item => {
                const itemCandidates = [
                    ...this._normalizeSerialCandidates(item.sn),
                    ...this._normalizeSerialCandidates(item.mac_address)
                ];
                return itemCandidates.some(c => targetCandidates.includes(c));
            });

            if (!onu) return null;

            const intf = (onu.interface || '').toUpperCase();
            const { optical, onuOptical } = await this._fetchInterfaceOptical(send, intf);
            const record = this._buildOntRecord(onu, activeMap, inactiveMap, { [intf]: optical }, { [intf]: onuOptical });
            return { ...record, service_ports: [] };
        });
    }

    async autofindall(slot = null) {
        return this.runSession(async (send) => {
            const boards = await prisma.serviceBoard.findMany({
                where: {
                    oltId: this.device.id,
                    ...(slot !== null && slot !== undefined ? { slot: Number(slot) } : {})
                },
                select: { type: true }
            }).catch(() => []);

            const boardTypes = Array.from(new Set(
                boards.map(b => String(b.type || '').trim().toLowerCase()).filter(t => t === 'gpon' || t === 'epon')
            ));
            if (boardTypes.length === 0) {
                boardTypes.push(await this.serviceBoardType(slot));
            }

            const combined = [];
            const seen = new Set();
            for (const serviceBoardType of boardTypes) {
                const cmd = serviceBoardType === 'gpon'
                    ? 'show gpon onu-rejected-information'
                    : `show ${serviceBoardType} rejected-onu`;
                console.log(`[BDCOM OLT ${this.device.name || this.device.ipAddress}] AutoFindAll | board=${serviceBoardType} | slot=${slot ?? 'all'} | cmd="${cmd}"`);
                let raw = await send(cmd).catch(() => '');
                if (serviceBoardType === 'gpon' && /unknown command|invalid input|incomplete command/i.test(raw || '')) {
                    const fallbackCmd = 'show gpon rejected-onu';
                    console.log(`[BDCOM OLT ${this.device.name || this.device.ipAddress}] AutoFindAll fallback cmd="${fallbackCmd}"`);
                    raw = await send(fallbackCmd).catch(() => '');
                }
                console.log(`[BDCOM OLT ${this.device.name || this.device.ipAddress}] AutoFindAll raw output:\n${raw}`);
                const parsed = this.parseRejectONT(raw);
                console.log(`[BDCOM OLT ${this.device.name || this.device.ipAddress}] AutoFindAll parsed count=${parsed.length}`);
                for (const item of parsed) {
                    const key = `${item.interface}:${item.ont_id_details}`;
                    if (seen.has(key)) continue;
                    seen.add(key);
                    combined.push(item);
                }
            }
            return combined;
        });
    }

    async autofind(frame, slot, port) {
        return this.runSession(async (send) => {
            const serviceBoardType = await this.serviceBoardType(slot);
            const cmd = serviceBoardType === 'gpon'
                ? `show gpon onu-rejected-information interface gpon ${slot}/${port}`
                : `show ${serviceBoardType} rejected-onu interface ${serviceBoardType} ${slot}/${port}`;
            console.log(`[BDCOM OLT ${this.device.name || this.device.ipAddress}] AutoFind | board=${serviceBoardType} | interface=${frame}/${slot}/${port} | cmd="${cmd}"`);
            let raw = await send(cmd);
            if (serviceBoardType === 'gpon' && /unknown command|invalid input|incomplete command/i.test(raw || '')) {
                const fallbackCmd = 'show gpon onu-rejected-information';
                console.log(`[BDCOM OLT ${this.device.name || this.device.ipAddress}] AutoFind fallback cmd="${fallbackCmd}"`);
                raw = await send(fallbackCmd);
            }
            console.log(`[BDCOM OLT ${this.device.name || this.device.ipAddress}] AutoFind raw output:\n${raw}`);
            const parsed = this.parseRejectONT(raw);
            console.log(`[BDCOM OLT ${this.device.name || this.device.ipAddress}] AutoFind parsed count=${parsed.length}`);
            return parsed;
        });
    }

    async registerONT(data) {
        const { slot, port, serial } = data;

        const serviceBoardType = await this.serviceBoardType(slot);
        const registerParam = serviceBoardType === 'epon' ? 'mac' : 'sn';
        const formattedSerial = (serviceBoardType === 'epon' || registerParam === 'mac')
            ? this._formatMac(serial)
            : serial;

        return this.runSession(async (send) => {
            const results = { ont_registration: {} };

            const ifaceCmd = `interface ${serviceBoardType} ${slot}/${port}`;
            const ontCommand = `${serviceBoardType} bind-onu ${registerParam} ${formattedSerial}`;
            console.log(`[BDCOM OLT ${this.device.name || this.device.ipAddress}] RegisterONT | board=${serviceBoardType} | iface="${ifaceCmd}" | cmd="${ontCommand}"`);
            const ifaceOut = await send(ifaceCmd);
            const regOut = (await send(ontCommand)).trim();
            console.log(`[BDCOM OLT ${this.device.name || this.device.ipAddress}] RegisterONT output | iface="${String(ifaceOut || '').trim()}" | result="${regOut}"`);
            results.ont_registration.result = regOut;
            await send('quit');

            return results;
        });
    }

    async deleteOnt(data) {
        const { slot, port, serial } = data;

        return this.runSession(async (send) => {
            const processLogs = { ont_deletion: "" };
            const serviceBoardType = await this.serviceBoardType(slot);
            const registerParam = serviceBoardType === 'epon' ? 'mac' : 'sn';
            const formattedSerial = (serviceBoardType === 'epon')
                ? this._formatMac(serial)
                : serial;

            await send(`interface ${serviceBoardType} ${slot}/${port}`);
            const deleteOutput = await send(`no ${serviceBoardType} bind-onu ${registerParam} ${formattedSerial}`);
            processLogs.ont_deletion = deleteOutput.trim();

            await send('quit');

            return processLogs;
        });
    }

    async executeCommand(command) {
        return this.runSession(async (send) => {
            const output = await send(command);
            return output.trim();
        });
    }

    // --- HELPERS ---

    _formatMac(mac) {
        if (!mac) return mac;
        const clean = String(mac).replace(/[^0-9a-fA-F]/g, '').toLowerCase();
        if (clean.length === 12) {
            return `${clean.slice(0, 4)}.${clean.slice(4, 8)}.${clean.slice(8, 12)}`;
        }
        return String(mac).trim().toLowerCase();
    }

    _normalizeOutput(text) {
        return String(text || '')
            .replace(/\r/g, '')
            .replace(/\x1B\[[0-9;]*[A-Za-z]/g, '')
            .replace(/[^\x20-\x7E\n]/g, '')
            .replace(/\s*[A-Za-z0-9_.-]+(?:_config(?:_(?:gpon|epon)\S*)?)?[>#]\s*$/gm, '');
    }

    _normalizeSerialCandidates(serial) {
        const raw = String(serial || '').trim().toLowerCase();
        if (!raw) return [];
        const candidates = new Set([raw]);
        const alnum = raw.replace(/[^0-9a-z]/g, '');
        if (alnum) candidates.add(alnum);

        // EPON MAC format
        const formattedMac = this._formatMac(raw);
        if (formattedMac) candidates.add(formattedMac.toLowerCase());

        // GPON 16-hex SN (e.g. 48575443455f949a) -> Vendor:Suffix (hwtc:455f949a)
        if (/^[0-9a-f]{16}$/.test(alnum)) {
            let vendor = '';
            for (let i = 0; i < 8; i += 2) {
                vendor += String.fromCharCode(parseInt(alnum.slice(i, i + 2), 16));
            }
            const suffix = alnum.slice(8);
            candidates.add(`${vendor.toLowerCase()}:${suffix}`);
            candidates.add(`${vendor.toLowerCase()}${suffix}`);
        }

        // GPON Vendor:Suffix (e.g. hwtc:455f949a or hwtc455f949a) -> 16-hex SN
        const vendorMatch = alnum.match(/^([a-z]{4})([0-9a-f]{8})$/);
        if (vendorMatch) {
            const hexVendor = vendorMatch[1].toUpperCase().split('').map(c => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
            candidates.add(`${hexVendor}${vendorMatch[2]}`.toLowerCase());
        }

        return [...candidates];
    }

    _mergeWrappedRows(text, rowStartRegex) {
        const lines = this._normalizeOutput(text).split('\n');
        const merged = [];
        let current = '';
        let prevEndedAtWrap = false;

        for (const rawLine of lines) {
            const line = rawLine.trimRight();
            if (!line) continue;

            if (
                line.startsWith('Interface ') ||
                line.includes('IntfName') ||
                line.includes('--------') ||
                line.startsWith('Bind Flag:') ||
                line.startsWith('Status   Config Status') ||
                line.startsWith('Time       Deactive Reason') ||
                line.startsWith('ive Duration Distance') ||
                line.startsWith('lS -') ||
                line.startsWith('fS -') ||
                line.startsWith('HO-')
            ) {
                if (current) {
                    merged.push(current.trim());
                    current = '';
                }
                merged.push(line);
                prevEndedAtWrap = false;
                continue;
            }

            if (rowStartRegex.test(line.trim())) {
                if (current) {
                    merged.push(current.trim());
                }
                current = line.trim();
            } else {
                if (current) {
                    current += (prevEndedAtWrap ? '' : ' ') + line.trim();
                } else {
                    merged.push(line.trim());
                }
            }
            prevEndedAtWrap = rawLine.length >= 79 && !/\s$/.test(rawLine);
        }

        if (current) {
            merged.push(current.trim());
        }

        return merged;
    }

    _convertInterfaceToFSP(interfaceStr) {
        if (!interfaceStr) return interfaceStr;
        const match = interfaceStr.match(/(?:EPON|GPON)(\d+)\/(\d+)/i);
        if (match) {
            const frame = match[1];
            const slot = match[2];
            return `${frame}/${slot}/0`;
        }
        return interfaceStr;
    }

    _toInt(value) {
        const n = parseInt(value, 10);
        return isNaN(n) ? null : n;
    }

    _toFloat(value) {
        const n = parseFloat(value);
        return isNaN(n) ? null : n;
    }

    // --- PARSERS ---

    parseOntTable(text) {
        const onuList = [];
        const lines = this._mergeWrappedRows(text, /^(?:EPON|GPON)\d+\/\d+:\d+/i);

        for (const line of lines) {
            if (!line) continue;

            if (
                line.startsWith('Interface ') ||
                line.includes('IntfName') ||
                line.includes('--------') ||
                line.startsWith('Bind Flag:')
            ) {
                continue;
            }

            if (/^GPON\d+\/\d+:\d+/i.test(line)) {
                const match = line.match(
                    /^(GPON\d+\/\d+:\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.+)$/i
                );
                if (!match) {
                    console.log('Skipping unparsable GPON ONU row:', line);
                    continue;
                }

                const full_name = match[1].toUpperCase();
                const [interfaceName, ontIdStr] = full_name.split(':');
                const activeTime = match[8].trim();

                onuList.push({
                    fsp: this._convertInterfaceToFSP(interfaceName),
                    interface: interfaceName.toUpperCase(),
                    full_name,
                    ont_id: parseInt(ontIdStr, 10),
                    sn: match[4],
                    mac_address: match[4].toLowerCase(),
                    vendor_id: match[2] === 'N/A' ? null : match[2],
                    model_id: match[3] === 'N/A' ? null : match[3],
                    loid: match[5] === 'N/A' ? null : match[5],
                    description: null,
                    bind_type: 'static(sn)',
                    bind_details: { type: 'static', method: 'sn', is_static: true, is_dynamic: false, raw: 'sn' },
                    status: match[6],
                    config_status: match[7] === 'N/A' ? null : match[7],
                    active_time: activeTime === 'N/A' ? null : activeTime,
                    dereg_reason: null
                });
                continue;
            }

            if (!/^EPON\d+\/\d+:\d+/i.test(line)) continue;

            const match8 = line.match(
                /^(EPON\d+\/\d+:\d+)\s+(\S+)\s+(\S+)\s+([0-9a-fA-F.]+)\s+(.+?)\s+(static\(\w+\)|dynamic\(\w+\)|static|dynamic)\s+(auto-configured|authenticated|lost|deregistered|offline|online|\S+)\s+(\S+.*)$/i
            );
            const match9 = !match8 ? line.match(
                /^(EPON\d+\/\d+:\d+)\s+(\S+)\s+(\S+)\s+([0-9a-fA-F.]+)\s+(\S+)\s+(.+?)\s+(static\(\w+\)|dynamic\(\w+\)|static|dynamic|\S+)\s+(\S+)\s+(\S+.*)$/i
            ) : null;

            if (!match8 && !match9) {
                console.log('Skipping unparsable ONU row:', line);
                continue;
            }

            const full_name = (match8 || match9)[1].toUpperCase();
            const vendor_id = (match8 || match9)[2];
            const model_id = (match8 || match9)[3];
            const mac_address = (match8 || match9)[4].toLowerCase();
            const loid = match9 ? (match9[5] === 'N/A' ? null : match9[5]) : null;
            const rawDesc = match8 ? match8[5] : match9[6];
            const description = rawDesc.trim() === 'N/A' ? null : rawDesc.trim();
            const bind_type = match8 ? match8[6] : match9[7];
            const status = match8 ? match8[7] : match9[8];
            const rawDereg = match8 ? match8[8] : match9[9];
            const dereg_reason = rawDereg.trim() === 'N/A' ? null : rawDereg.trim();

            const [interfaceName, ontIdStr] = full_name.split(':');

            onuList.push({
                fsp: this._convertInterfaceToFSP(interfaceName),
                interface: interfaceName.toUpperCase(),
                full_name,
                ont_id: parseInt(ontIdStr, 10),
                sn: mac_address,
                mac_address,
                vendor_id,
                model_id,
                loid,
                description,
                bind_type,
                bind_details: this.parseBindType(bind_type),
                status,
                dereg_reason
            });
        }

        console.log('PARSED ONU COUNT:', onuList.length);
        return onuList;
    }

    parseActiveOnu(text) {
        const result = {};
        const lines = this._mergeWrappedRows(text, /^(?:EPON|GPON)\d+\/\d+:\d+/i);

        for (const line of lines) {
            if (!line) continue;

            if (
                line.startsWith('Interface ') ||
                line.includes('IntfName') ||
                line.includes('--------')
            ) {
                continue;
            }

            if (/^GPON\d+\/\d+:\d+/i.test(line)) {
                const cleanLine = line.replace(/\s+[A-Za-z0-9._-]+(?:_config(?:_[^\s#>]*)?)?[>#]\s*$/, '');
                const match = cleanLine.match(
                    /^(GPON\d+\/\d+:\d+)\s+(\S+)\s+(\S+)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}|N\/A)\s+(\S+)\s+([\d.]+|N\/A)$/i
                );
                if (!match) {
                    console.log('Skipping unparsable GPON ACTIVE row:', line);
                    continue;
                }

                result[match[1].toUpperCase()] = {
                    full_name: match[1].toUpperCase(),
                    sn: match[2],
                    mac_address: match[2].toLowerCase(),
                    status: 'active',
                    oam_status: 'success',
                    distance: match[6] === 'N/A' ? null : parseFloat(match[6]),
                    rtt: null,
                    last_reg_time: match[4] === 'N/A' ? null : match[4],
                    last_dereg_time: null,
                    last_dereg_reason: null,
                    alive_time: match[5] === 'N/A' ? null : match[5]
                };
                continue;
            }

            if (!/^EPON\d+\/\d+:\d+/i.test(line)) continue;

            const match = line.match(
                /^(EPON\d+\/\d+:\d+)\s+([0-9a-fA-F.]+)\s+(\S+)\s+(\S+)\s+(\d+)\s+(\d+)\s+(\d{4}[.-]\d{2}[.-]\d{2}[.\s]+\d{2}:\d{2}:\d{2}|N\/A)\s+(\d{4}[.-]\d{2}[.-]\d{2}[.\s]+\d{2}:\d{2}:\d{2}|N\/A)\s+(\S+)\s+(\S+)$/i
            );

            if (!match) {
                console.log('Skipping unparsable ACTIVE row:', line);
                continue;
            }

            result[match[1].toUpperCase()] = {
                full_name: match[1].toUpperCase(),
                mac_address: match[2].toLowerCase(),
                status: match[3],
                oam_status: match[4],
                distance: parseInt(match[5], 10),
                rtt: parseInt(match[6], 10),
                last_reg_time: match[7],
                last_dereg_time: match[8],
                last_dereg_reason: match[9],
                alive_time: match[10]
            };
        }

        return result;
    }

    parseInactiveOnu(text) {
        const result = {};
        const lines = this._mergeWrappedRows(text, /^(?:EPON|GPON)\d+\/\d+:\d+/i);

        for (const line of lines) {
            if (!line) continue;

            if (
                line.startsWith('Interface ') ||
                line.includes('IntfName') ||
                line.includes('--------')
            ) {
                continue;
            }

            if (/^GPON\d+\/\d+:\d+/i.test(line)) {
                const match = line.match(
                    /^(GPON\d+\/\d+:\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}|N\/A)\s+(.+)$/i
                );
                if (!match) {
                    console.log('Skipping unparsable GPON INACTIVE row:', line);
                    continue;
                }

                const deregReason = match[6].trim();
                result[match[1].toUpperCase()] = {
                    full_name: match[1].toUpperCase(),
                    sn: match[2],
                    mac_address: match[2].toLowerCase(),
                    status: match[4],
                    last_reg_time: null,
                    last_dereg_time: match[5] === 'N/A' ? null : match[5],
                    last_dereg_reason: deregReason === 'N/A' ? null : deregReason,
                    absent_time: null
                };
                continue;
            }

            if (!/^EPON\d+\/\d+:\d+/i.test(line)) continue;

            const match = line.match(
                /^(EPON\d+\/\d+:\d+)\s+([0-9a-fA-F.]+)\s+(\S+)\s+(\d{4}[.-]\d{2}[.-]\d{2}[.\s]+\d{2}:\d{2}:\d{2}|N\/A)\s+(\d{4}[.-]\d{2}[.-]\d{2}[.\s]+\d{2}:\d{2}:\d{2}|N\/A)\s+(\S+)\s+(\S+)$/i
            );

            if (!match) {
                console.log('Skipping unparsable INACTIVE row:', line);
                continue;
            }

            result[match[1].toUpperCase()] = {
                full_name: match[1].toUpperCase(),
                mac_address: match[2].toLowerCase(),
                status: match[3],
                last_reg_time: match[4],
                last_dereg_time: match[5],
                last_dereg_reason: match[6],
                absent_time: match[7]
            };
        }

        return result;
    }

    parseOpticalPort(text) {
        const result = {
            olt: {
                interface: null,
                temperature: null,
                voltage: null,
                current: null,
                tx_power: null
            },
            onus: {}
        };

        const lines = this._normalizeOutput(text).split('\n');

        for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line) continue;
            if (line.includes('Temperature(degree)')) continue;
            if (line.includes('RxPower(dBm)')) continue;
            if (line.includes('-----------')) continue;

            let m = line.match(/^(epon|gpon)(\d+\/\d+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)$/i);
            if (m) {
                result.olt = {
                    interface: `${m[1]}${m[2]}`.toUpperCase(),
                    temperature: this._toFloat(m[3]),
                    voltage: this._toFloat(m[4]),
                    current: this._toFloat(m[5]),
                    tx_power: this._toFloat(m[6])
                };
                continue;
            }

            m = line.match(/^(epon|gpon)(\d+\/\d+:\d+)\s+([-\d.]+)$/i);
            if (m) {
                result.onus[`${m[1]}${m[2]}`.toUpperCase()] = {
                    rx_power: this._toFloat(m[3])
                };
            }
        }

        return result;
    }

    parseGponOnuOpticalPort(text) {
        const result = {};
        const lines = this._normalizeOutput(text).split('\n');

        for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line) continue;
            if (line.includes('IntfName') || line.includes('Temp(degree)') || line.includes('------------')) continue;

            const match = line.match(
                /^gpon(\d+\/\d+:\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)$/i
            );
            if (!match) continue;

            result[`GPON${match[1]}`.toUpperCase()] = {
                temperature: this._toFloat(match[2]),
                voltage: this._toFloat(match[3]),
                current: this._toFloat(match[4]),
                rx_power: this._toFloat(match[5]),
                tx_power: this._toFloat(match[6])
            };
        }

        return result;
    }

    parseOnuCtcOpticalPort(text) {
        const result = {};
        const lines = this._normalizeOutput(text).split('\n');

        for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line) continue;
            if (line.includes('IntfName')) continue;
            if (line.includes('Temp(degree)')) continue;
            if (line.includes('------------')) continue;

            const match = line.match(
                /^epon(\d+\/\d+:\d+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)$/i
            );

            if (!match) continue;

            result[`EPON${match[1]}`.toUpperCase()] = {
                temperature: this._toFloat(match[2]),
                voltage: this._toFloat(match[3]),
                current: this._toFloat(match[4]), // Bias current
                tx_power: this._toFloat(match[5]),
                rx_power: this._toFloat(match[6])
            };
        }

        return result;
    }

    parseRejectONT(text) {
        const rejectedONUs = [];
        const lines = this._normalizeOutput(text).split('\n');
        let currentInterface = null;

        for (const line of lines) {
            const trimmedLine = line.trim();

            const interfaceMatch = trimmedLine.match(/ONU rejected to register on interface ((?:EPON|GPON)\d+\/\d+):/i)
                || trimmedLine.match(/^((?:EPON|GPON)\d+\/\d+)\s*:/i);
            if (interfaceMatch) {
                currentInterface = interfaceMatch[1];
                continue;
            }

            if (trimmedLine.includes('INDEX') || trimmedLine.includes('-----') || !trimmedLine) {
                continue;
            }

            const parts = trimmedLine.split(/\s+/).filter(p => p.length > 0);

            if (parts.length >= 6 && /^\d+$/.test(parts[0])) {
                rejectedONUs.push({
                    interface: currentInterface,
                    index: parseInt(parts[0], 10),
                    ont_id_details: parts[1],
                    discovered_at: `${parts[2]} ${parts[3]}`,
                    loid: parts[4] === '(N/A)' ? null : parts[4],
                    password: parts[5] === '(N/A)' ? null : parts[5]
                });
            } else if (parts.length >= 3 && /^(?:GPON|EPON)\d+\/\d+/i.test(parts[0])) {
                // GPON table format: GPON0/1  <SN/MAC>  <Timestamp/Status...>
                rejectedONUs.push({
                    interface: parts[0],
                    index: rejectedONUs.length + 1,
                    ont_id_details: parts[1],
                    discovered_at: parts.slice(2, 4).join(' ') || null,
                    loid: null,
                    password: null
                });
            }
        }

        return rejectedONUs;
    }

    parseOntInfoByMAC(text, macAddress) {
        const all = this.parseOntTable(text);
        const formattedMac = this._formatMac(macAddress).toLowerCase();
        const rawMac = String(macAddress || '').replace(/[^0-9a-fA-F]/g, '').toLowerCase();
        return all.find(item => {
            const itemMac = (item.mac_address || '').toLowerCase();
            const itemRaw = itemMac.replace(/[^0-9a-fA-F]/g, '');
            return itemMac === formattedMac || itemRaw === rawMac;
        }) || null;
    }

    parseBindType(bindType) {
        const result = {
            type: 'unknown',
            method: 'unknown',
            is_static: false,
            is_dynamic: false,
            raw: bindType
        };

        if (!bindType || bindType === 'N/A') {
            return result;
        }

        if (bindType.includes('static')) {
            result.is_static = true;
            result.type = 'static';
        } else if (bindType.includes('dynamic')) {
            result.is_dynamic = true;
            result.type = 'dynamic';
        }

        if (bindType.includes('(mS)')) {
            result.method = 'mac-address';
            result.is_static = true;
            result.bind_flag = 'mS';
        } else if (bindType.includes('(mD)')) {
            result.method = 'mac-address';
            result.is_dynamic = true;
            result.bind_flag = 'mD';
        } else if (bindType.includes('(lS)')) {
            result.method = 'loid';
            result.is_static = true;
            result.bind_flag = 'lS';
        } else if (bindType.includes('(lD)')) {
            result.method = 'loid';
            result.is_dynamic = true;
            result.bind_flag = 'lD';
        } else if (bindType.includes('(fS)')) {
            result.method = 'force';
            result.is_static = true;
            result.bind_flag = 'fS';
        }

        return result;
    }

    parseOpticalInfo(text) {
        const optical = {
            rx_power: "N/A",
            tx_power: "N/A",
            temperature: "N/A",
            voltage: "N/A",
            current: "N/A"
        };

        const lines = this._normalizeOutput(text).split('\n');
        for (const line of lines) {
            const rxMatch = line.match(/Rx optical power\(dBm\)\s*:\s*([-\d.]+)/i);
            if (rxMatch) optical.rx_power = `${rxMatch[1]} dBm`;

            const txMatch = line.match(/Tx optical power\(dBm\)\s*:\s*([-\d.]+)/i);
            if (txMatch) optical.tx_power = `${txMatch[1]} dBm`;

            const tempMatch = line.match(/Temperature\(C\)\s*:\s*([-\d.]+)/i);
            if (tempMatch) optical.temperature = `${tempMatch[1]} C`;

            const voltMatch = line.match(/Voltage\(V\)\s*:\s*([-\d.]+)/i);
            if (voltMatch) optical.voltage = `${voltMatch[1]} V`;

            const currMatch = line.match(/Laser bias current\(mA\)\s*:\s*([-\d.]+)/i);
            if (currMatch) optical.current = `${currMatch[1]} mA`;
        }

        return optical;
    }

    parseServicePortByOnt(text) {
        const results = [];
        const lines = this._normalizeOutput(text).replace(/---- More.*?\n/g, '').split('\n');

        for (const line of lines) {
            const trimmed = line.trim();
            if (/^\s*\d+\s+\d+/.test(trimmed)) {
                const parts = trimmed.split(/\s+/);
                if (parts.length >= 8) {
                    results.push({
                        index: parseInt(parts[0], 10) || null,
                        vlan: parseInt(parts[1], 10) || null,
                        vlan_attr: parts[2] || 'N/A',
                        port_type: parts[3] || 'N/A',
                        fsp: parts[4]?.replace(/\s+/g, '') || 'N/A',
                        ont_id: parseInt(parts[5], 10) || null,
                        gem_index: parseInt(parts[6], 10) || null,
                        flow_type: parts[7] || 'N/A',
                        flow_para: parts[8] || 'N/A',
                        rx: parts[9] || 'N/A',
                        tx: parts[10] || 'N/A',
                        state: parts[11]?.toLowerCase() || 'unknown'
                    });
                }
            }
        }

        return results;
    }

    parseServicePortTable(text) {
        const results = [];
        const clean = this._normalizeOutput(text)
            .replace(/---- More.*?\n/g, '')
            .split('\n')
            .filter(l => /^\s*\d+\s+\d+/.test(l));

        const regex = /^\s*(\d+)\s+(\d+)\s+(\w+)\s+(\w+)\s+(\d+\/\d+\s*\/\d+)\s+(\d+)\s+(\d+)\s+(\w+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(up|down)/i;

        for (const line of clean) {
            const m = line.match(regex);
            if (!m) continue;

            results.push({
                index: Number(m[1]),
                vlan: Number(m[2]),
                vlan_attr: m[3],
                port_type: m[4],
                fsp: m[5].replace(/\s+/g, ''),
                ont_id: Number(m[6]),
                gemport: Number(m[7]),
                flow_type: m[8],
                flow_para: m[9],
                rx: m[10],
                tx: m[11],
                state: m[12].toLowerCase()
            });
        }

        return results;
    }

    parseExtendedInfo(text) {
        const results = {};
        const blocks = this._normalizeOutput(text).split(/-----------------------------------------------------------------------------/);
        let currentFSP = "";

        blocks.forEach(block => {
            const fspHeader = block.match(/In port\s+(\d+\/\s*\d+\/\d+)/);
            if (fspHeader) currentFSP = fspHeader[1].replace(/\s+/g, '');

            const idMatch = block.match(/ONT-ID\s+:\s+(\d+)/);
            if (idMatch) {
                const id = idMatch[1];
                const internalFsp = block.match(/F\/S\/P\s+:\s+(\d+\/\d+\/\d+)/);
                const fsp = internalFsp ? internalFsp[1] : currentFSP;

                results[`${fsp}-${id}`] = {
                    last_down_cause: this.extractValue(block, "Last down cause"),
                    last_up_time: this.extractValue(block, "Last up time"),
                    last_down_time: this.extractValue(block, "Last down time"),
                    ont_online_duration: this.extractValue(block, "ONT online duration"),
                    line_profile_id: this.extractValue(block, "Line profile ID"),
                    service_profile_id: this.extractValue(block, "Service profile ID")
                };
            }
        });

        return results;
    }

    parseAutofind(text) {
        const entries = this._normalizeOutput(text).split(/----------------------------------------------------------------------------/);
        const results = [];

        entries.forEach(entry => {
            const fspMatch = entry.match(/F\/S\/P\s+:\s+(\d+\/\d+\/\d+)/);
            const snMatch = entry.match(/Ont SN\s+:\s+([A-Z0-9]+)/);
            const timeMatch = entry.match(/Ont autofind time\s+:\s+(.+)/);

            if (fspMatch && snMatch) {
                results.push({
                    service_port: fspMatch[1],
                    ont_id_details: snMatch[1],
                    discovered_at: timeMatch ? timeMatch[1].trim() : 'Unknown'
                });
            }
        });

        return results;
    }

    parseOntInfoBySN(text) {
        const kv = (key) => this.extractValue(text, key);
        const ont = {
            fsp: kv("F/S/P"),
            ont_id: kv("ONT-ID"),
            sn: kv("SN")?.split(' ')[0],
            description: kv("Description"),
            control_flag: kv("Control flag"),
            run_state: kv("Run state"),
            config_state: kv("Config state"),
            match_state: kv("Match state"),
            isolation_state: kv("Isolation state"),
            distance: kv("ONT distance(m)"),
            battery_state: kv("ONT battery state"),
            last_up_time: kv("Last up time"),
            last_down_time: kv("Last down time"),
            last_down_cause: kv("Last down cause"),
            last_dying_gasp_time: kv("Last dying gasp time"),
            online_duration: kv("ONT online duration"),
            system_uptime: kv("ONT system up duration"),
            line_profile_id: kv("Line profile ID"),
            line_profile_name: kv("Line profile name"),
            service_profile_id: kv("Service profile ID"),
            service_profile_name: kv("Service profile name"),
            mapping_mode: kv("Mapping mode"),
            qos_mode: kv("Qos mode"),
            tr069: kv("TR069 management"),
            tconts: [],
            gems: [],
            vlan_translations: []
        };

        const tcontRegex = /<T-CONT\s+(\d+)>\s+DBA Profile-ID:(\d+)/g;
        let tMatch;
        while ((tMatch = tcontRegex.exec(text)) !== null) {
            ont.tconts.push({ id: tMatch[1], dba_profile: tMatch[2] });
        }

        const gemBlockRegex = /<Gem Index\s+(\d+)>([\s\S]*?)(?=<Gem Index|Service profile ID|$)/g;
        let gMatch;
        while ((gMatch = gemBlockRegex.exec(text)) !== null) {
            const gemIndex = gMatch[1];
            const vlanRowRegex = /^\s*\d+\s+(\d+)\s+-/gm;
            let vlanMatch;
            while ((vlanMatch = vlanRowRegex.exec(gMatch[2])) !== null) {
                ont.gems.push({ gem_index: gemIndex, vlan: vlanMatch[1] });
            }
        }

        const transRegex = /ETH\s+(\d+)\s+Translation\s+(\d+)\s+(\d+)\s+-\s+(\d+)/g;
        let trMatch;
        while ((trMatch = transRegex.exec(text)) !== null) {
            ont.vlan_translations.push({
                port: trMatch[1],
                index: trMatch[2],
                s_vlan: trMatch[3],
                c_vlan: trMatch[4]
            });
        }

        return ont;
    }

    parseOpticalTable(text, singleOntId = null) {
        const results = {};
        const tableRegex = /^\s*(\d+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(\d+)/gm;
        let m;
        let foundTable = false;

        while ((m = tableRegex.exec(text)) !== null) {
            foundTable = true;
            results[m[1]] = {
                rx_power: `${m[2]} dBm`,
                tx_power: `${m[3]} dBm`,
                olt_rx_power: `${m[4]} dBm`,
                temperature: `${m[5]} C`,
                voltage: `${m[6]} V`,
                current: `${m[7]} mA`,
                distance: `${m[8]} m`
            };
        }

        if (!foundTable && singleOntId !== null) {
            const rx = this.extractValue(text, "Rx optical power(dBm)");
            const tx = this.extractValue(text, "Tx optical power(dBm)");
            const oltRx = this.extractValue(text, "OLT Rx ONT optical power(dBm)");
            const temp = this.extractValue(text, "Temperature(C)");
            const volt = this.extractValue(text, "Voltage(V)");
            const curr = this.extractValue(text, "Laser bias current(mA)");

            if (rx !== "N/A") {
                results[singleOntId] = {
                    rx_power: `${rx} dBm`,
                    tx_power: `${tx} dBm`,
                    olt_rx_power: `${oltRx} dBm`,
                    temperature: `${temp} C`,
                    voltage: `${volt} V`,
                    current: `${curr} mA`
                };
            }
        }

        return results;
    }

    extractValue(text, label) {
        const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const regex = new RegExp(`${escapedLabel}\\s*:\\s*([^\\r\\n]+)`, 'i');
        const match = String(text || '').match(regex);
        return match ? match[1].trim() : "N/A";
    }

    _parseBandwidthKbps(value) {
        if (!value) return 102400;
        const raw = String(value).trim().toLowerCase();
        const num = parseFloat(raw);
        if (isNaN(num) || num <= 0) return 102400;
        if (raw.includes('g')) return Math.round(num * 1000000);
        if (raw.includes('m') || num < 1000) return Math.round(num * 1000);
        return Math.round(num);
    }

    async createVlan({ vlanId, name }) {
        const id = Number(vlanId);
        if (!id || id < 1 || id > 4094) throw new Error('Invalid VLAN ID');
        const safeName = String(name || `VLAN_${id}`).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32);

        return this.runSession(async (send) => {
            const outputs = [];
            outputs.push(await send(`vlan ${id}`));
            if (safeName) {
                outputs.push(await send(`name ${safeName}`).catch(() => ''));
            }
            outputs.push(await send('exit').catch(() => ''));
            return { success: true, output: outputs.filter(Boolean).join('\n') };
        });
    }

    async deleteVlan(vlanId) {
        const id = Number(vlanId);
        if (!id || id < 1 || id > 4094) throw new Error('Invalid VLAN ID');
        return this.runSession(async (send) => {
            const out = await send(`no vlan ${id}`);
            return { success: true, output: out };
        });
    }

    async getVlans() {
        return this.runSession(async (send) => {
            const raw = await send('show vlan');
            const vlans = [];
            const seen = new Set();
            const lines = String(raw || '').replace(/\r/g, '').split('\n');
            for (const line of lines) {
                const m = line.match(/^\s*(\d{1,4})\s+(\S+)\s+(Static|Dynamic|Active|Inactive)/i);
                if (!m) continue;
                const vlanId = Number(m[1]);
                if (vlanId < 1 || vlanId > 4094 || seen.has(vlanId)) continue;
                seen.add(vlanId);
                vlans.push({
                    vlanId,
                    name: m[2].trim(),
                    description: `Synced from BDCOM OLT (${m[3]})`,
                    vlanType: 'standard',
                    status: 'active'
                });
            }
            return vlans;
        });
    }

    async createProfile(profile) {
        const boardType = await this.serviceBoardType();
        const profileId = String(profile.profileId || '').trim();
        const safeName = String(profile.name || `Profile_${profileId}`).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32);
        const type = String(profile.type || 'line').toLowerCase();

        const buildBdcomDbaCommands = async (send, id) => {
            const maxKbps = this._parseBandwidthKbps(profile.upstreamBandwidth || profile.downstreamBandwidth || '1024000');
            const dbaType = String(profile.dbaType || profile.tcontType || 'type4').toLowerCase();
            const fixKbps = profile.fixedBandwidth ? this._parseBandwidthKbps(profile.fixedBandwidth) : maxKbps;
            const assureKbps = profile.assuredBandwidth ? this._parseBandwidthKbps(profile.assuredBandwidth) : Math.max(1024, Math.round(maxKbps / 2));

            const out = [];
            out.push(await send(`gpon profile dba ${id}`).catch(() => ''));
            if (dbaType === 'type1') {
                out.push(await send(`bandwidth fixed ${fixKbps}`).catch(() => ''));
            } else if (dbaType === 'type2') {
                out.push(await send(`bandwidth assured ${assureKbps}`).catch(() => ''));
            } else if (dbaType === 'type3') {
                out.push(await send(`bandwidth assured ${assureKbps} maximum ${maxKbps}`).catch(() => ''));
            } else if (dbaType === 'type5') {
                out.push(await send(`bandwidth fixed ${fixKbps} assured ${assureKbps} maximum ${maxKbps}`).catch(() => ''));
            } else {
                out.push(await send(`bandwidth maximum ${maxKbps}`).catch(() => ''));
            }
            out.push(await send('exit').catch(() => ''));
            return out;
        };

        return this.runSession(async (send) => {
            const outputs = [];
            if (boardType === 'gpon') {
                if (type === 'dba') {
                    outputs.push(...(await buildBdcomDbaCommands(send, profileId)));
                } else if (type === 'line') {
                    const dbaProfileId = String(profile.dbaProfileId || profileId).trim();
                    const tcontId = Number(profile.tcontId || 1);
                    const gemId = Number(profile.gemId || 1);

                    if (!profile.dbaProfileId || profile.createDbaIfMissing) {
                        outputs.push(...(await buildBdcomDbaCommands(send, dbaProfileId)));
                    }

                    outputs.push(await send(`gpon profile line ${profileId}`));
                    outputs.push(await send(`tcont ${tcontId} dba-profile ${dbaProfileId}`).catch(() => ''));
                    outputs.push(await send(`gemport ${gemId} tcont ${tcontId}`).catch(() => ''));
                    outputs.push(await send('exit').catch(() => ''));

                    const vlans = Array.isArray(profile.vlans) ? profile.vlans : [];
                    if (vlans.length > 0 && Number(vlans[0]) > 0) {
                        outputs.push(await send(`gpon profile onu-vlan ${safeName}`).catch(() => ''));
                        outputs.push(await send(`gpon-profile vlan mode tag`).catch(() => ''));
                        outputs.push(await send(`gpon-profile vlan pvid ${Number(vlans[0])}`).catch(() => ''));
                        outputs.push(await send('exit').catch(() => ''));
                    }
                } else {
                    const ethPorts = profile.ethPorts === 'adaptive' ? 4 : Number(profile.ethPorts || 4);
                    outputs.push(await send(`gpon profile srv ${profileId}`));
                    outputs.push(await send(`rx-capability ${ethPorts} tx-capability 1`).catch(() => ''));
                    const vlans = Array.isArray(profile.vlans) ? profile.vlans : [];
                    const transVlan = Number(profile.portVlanTranslation || vlans[0] || 0);
                    if (transVlan >= 1 && transVlan <= 4094) {
                        const ethIdx = Number(profile.portVlanEth || 1);
                        outputs.push(await send(`uni eth ${ethIdx} vlan mode tag`).catch(() => ''));
                        outputs.push(await send(`uni eth ${ethIdx} vlan pvid ${transVlan}`).catch(() => ''));
                    }
                    outputs.push(await send('exit').catch(() => ''));
                }
            } else {
                // EPON
                if (type === 'dba') {
                    outputs.push(await send(`epon sla-profile ${safeName}`).catch(() => ''));
                    outputs.push(await send('exit').catch(() => ''));
                } else if (type === 'line') {
                    outputs.push(await send(`epon onu-config-template ${safeName}`).catch(() => ''));
                    outputs.push(await send('exit').catch(() => ''));
                } else {
                    outputs.push(await send(`epon sla-profile ${safeName}`).catch(() => ''));
                    outputs.push(await send('exit').catch(() => ''));
                }
            }
            if (profile.autoSave) {
                outputs.push(await send('write').catch(() => ''));
            }
            return { success: true, output: outputs.filter(Boolean).join('\n') };
        });
    }

    async deleteProfile({ profileId, name, type }) {
        const boardType = await this.serviceBoardType();
        const safeName = String(name || profileId).replace(/[^a-zA-Z0-9_-]/g, '_');
        const normalizedType = String(type || 'line').toLowerCase();
        return this.runSession(async (send) => {
            if (boardType === 'gpon') {
                const cmd = normalizedType === 'dba'
                    ? `no gpon profile dba ${profileId}`
                    : normalizedType === 'service'
                        ? `no gpon profile srv ${profileId}`
                        : `no gpon profile line ${profileId}`;
                const out = await send(cmd);
                return { success: true, output: out };
            }
            const cmd = String(type || 'line').toLowerCase() === 'service'
                ? `no epon sla-profile ${safeName}`
                : `no epon onu-config-template ${safeName}`;
            const out = await send(cmd);
            return { success: true, output: out };
        });
    }

    async getProfiles() {
        const boardType = await this.serviceBoardType();
        return this.runSession(async (send) => {
            const profiles = [];
            const seen = new Set();
            const addProfile = (p) => {
                const key = `${p.type}:${p.profileId}`;
                if (seen.has(key)) return;
                seen.add(key);
                profiles.push(p);
            };

            if (boardType === 'gpon') {
                const lineRaw = await send('show profile line').catch(() => '');
                for (const line of String(lineRaw || '').replace(/\r/g, '').split('\n')) {
                    const m = line.match(/^\s*(\d+)\s+(\S+)/);
                    if (m) addProfile({ profileId: m[1], name: m[2], type: 'line', description: 'Synced from BDCOM GPON Line Profile' });
                }
                const srvRaw = await send('show profile srv').catch(() => '');
                for (const line of String(srvRaw || '').replace(/\r/g, '').split('\n')) {
                    const m = line.match(/^\s*(\d+)\s+(\S+)/);
                    if (m) addProfile({ profileId: m[1], name: m[2], type: 'service', description: 'Synced from BDCOM GPON Service Profile' });
                }
                const onuVlanRaw = await send('show gpon profile onu-vlan').catch(() => '');
                for (const line of String(onuVlanRaw || '').replace(/\r/g, '').split('\n')) {
                    const m = line.match(/gpon\s+profile\s+onu-vlan\s+(\S+)/i);
                    if (m) addProfile({ profileId: m[1], name: m[1], type: 'service', description: 'Synced from BDCOM ONU-VLAN Profile' });
                }
            } else {
                const runRaw = await send('show running-config').catch(() => '');
                for (const line of String(runRaw || '').replace(/\r/g, '').split('\n')) {
                    const m1 = line.match(/^epon\s+onu-config-template\s+(\S+)/i);
                    if (m1) addProfile({ profileId: m1[1], name: m1[1], type: 'line', description: 'Synced from BDCOM EPON Template' });
                    const m2 = line.match(/^epon\s+sla-profile\s+(\S+)/i);
                    if (m2) addProfile({ profileId: m2[1], name: m2[1], type: 'service', description: 'Synced from BDCOM EPON SLA Profile' });
                }
            }
            return profiles;
        });
    }
}

module.exports = BdcomOLTDriver;