module.exports = {
    SERVICE_CODES: {
        TSHUL: 'TSHUL',
        RADIUS: 'RADIUS',
        ESEWA: 'ESEWA',
        KHALTI: 'KHALTI',
        NEPALPAY_QR: 'NEPALPAY_QR',
        NETTV: 'NETTV',
        VIANET: 'VIANET',
        YEASTAR: 'YEASTAR',
        ASTERISK: 'ASTERISK',
        MIKROTIK: 'MIKROTIK',
        HUAWEI_OLT: 'HUAWEI_OLT',
        ZTE_OLT: 'ZTE_OLT',
        FORTIGATE: 'FORTIGATE',
        CRM: 'CRM',
        TICKETING: 'TICKETING',
        SMS_GATEWAY: 'SMS_GATEWAY',
        EMAIL_SERVICE: 'EMAIL_SERVICE',
        GENIEACS: 'GENIEACS',
        AAKASHSMS: 'AAKASHSMS',
        SPARROWSMS: 'SPARROWSMS',
        KASHTRIX_SMS_GATEWAY: 'KASHTRIX_SMS_GATEWAY',
        TWILIO: 'TWILIO',
        NEPURIX: 'NEPURIX',
        EXTERNAL_PAYMENT: 'EXTERNAL_PAYMENT'
    },

    SERVICE_CATEGORIES: {
        BILLING: 'BILLING',
        AUTHENTICATION: 'AUTHENTICATION',
        PAYMENT: 'PAYMENT',
        STREAMING: 'STREAMING',
        NETWORK: 'NETWORK',
        VOIP: 'VOIP',
        SECURITY: 'SECURITY',
        COMMUNICATION: 'COMMUNICATION',
        ACS: 'ACS',
        OTHER: 'OTHER'
    },

    CREDENTIAL_TYPES: {
        API_KEY: 'api_key',
        USERNAME_PASSWORD: 'username_password',
        APP_KEY_SECRET: 'app_key_secret',
        OAUTH2: 'oauth2',
        TOKEN: 'token',
        SSH_KEY: 'ssh_key',
        BASIC_AUTH: 'basic_auth'
    },

    // Default credential structures for each service
    DEFAULT_CREDENTIALS: {
        TSHUL: [
            { credentialType: 'username_password', key: 'username', label: 'Username', required: true },
            { credentialType: 'username_password', key: 'password', label: 'Password', isEncrypted: true, required: true },
            { credentialType: 'api_key', key: 'base_url', label: 'Base URL', required: true }
        ],
        RADIUS: [
            { credentialType: 'username_password', key: 'username', label: 'Username', required: true },
            { credentialType: 'username_password', key: 'password', label: 'Password', isEncrypted: true, required: true },
            { credentialType: 'api_key', key: 'base_url', label: 'Base URL', required: true }
        ],
        ESEWA: [
            { credentialType: 'api_key', key: 'client_id', label: 'Client ID (Web/Mobile only)', required: false },
            { credentialType: 'api_key', key: 'client_secret', label: 'Client Secret (Web/Mobile only)', isEncrypted: true, required: false },
            { credentialType: 'api_key', key: 'merchant_code', label: 'Merchant Code (Web/Mobile only)', required: false },
            { credentialType: 'api_key', key: 'base_url', label: 'Base URL (Web/Mobile only)', required: false }
        ],
        KHALTI: [
            { credentialType: 'api_key', key: 'public_key', label: 'Public Key', required: true },
            { credentialType: 'api_key', key: 'secret_key', label: 'Secret Key', isEncrypted: true, required: true },
            { credentialType: 'api_key', key: 'base_url', label: 'Base URL', required: true }
        ],
        NEPALPAY_QR: [
            { credentialType: 'api_key', key: 'merchant_id', label: 'Merchant ID', required: true },
            { credentialType: 'api_key', key: 'merchant_name', label: 'Merchant Name', required: true },
            { credentialType: 'api_key', key: 'terminal_id', label: 'Terminal ID', required: false },
            { credentialType: 'api_key', key: 'acquirer_id', label: 'Acquirer ID', required: false },
            { credentialType: 'api_key', key: 'merchant_category_code', label: 'MCC (Default 4814)', required: false },
            { credentialType: 'api_key', key: 'merchant_city', label: 'Merchant City', required: false },
            { credentialType: 'username_password', key: 'username', label: 'NCHL API Username (Optional)', required: false },
            { credentialType: 'username_password', key: 'password', label: 'NCHL API Password (Optional)', isEncrypted: true, required: false },
            { credentialType: 'api_key', key: 'private_key_pem', label: 'RSA Private Key PEM (Optional)', isEncrypted: true, required: false },
            { credentialType: 'api_key', key: 'base_url', label: 'NCHL API Base URL (Optional)', required: false }
        ],
        EXTERNAL_PAYMENT: [
            { credentialType: 'username_password', key: 'username', label: 'API Username', required: true },
            { credentialType: 'username_password', key: 'password', label: 'API Password', isEncrypted: true, required: true },
            { credentialType: 'api_key', key: 'api_key', label: 'API Key (Optional)', required: false },
            { credentialType: 'api_key', key: 'base_url', label: 'Gateway URL (Optional)', required: false }
        ],
        NETTV: [
            { credentialType: 'api_key', key: 'api_key', label: 'API Key', required: true },
            { credentialType: 'api_key', key: 'api_secret', label: 'API Secret', isEncrypted: true, required: true },
            { credentialType: 'api_key', key: 'reseller_id', label: 'Reseller ID', required: true, isEncrypted: false },
            { credentialType: 'username_password', key: 'reseller_username', label: 'Reseller Username', required: false, isEncrypted: false },
            { credentialType: 'api_key', key: 'base_url', label: 'Base URL', required: true }
        ],
        YEASTAR: [
            { credentialType: 'api_key', key: 'pbx_ip', label: 'PBX IP', required: true, isEncrypted: false },
            { credentialType: 'api_key', key: 'api_port', label: 'API Port', required: false, description: 'Default: 80', isEncrypted: false },
            { credentialType: 'api_key', key: 'tcp_port', label: 'TCP Port', required: false, description: 'Default: 8333', isEncrypted: false },
            { credentialType: 'username_password', key: 'username', label: 'Username', required: true, isEncrypted: false },
            { credentialType: 'username_password', key: 'password', label: 'Password', isEncrypted: true, required: true },
        ],
        ASTERISK: [
            { credentialType: 'username_password', key: 'ami_host', label: 'AMI Host/IP', required: true },
            { credentialType: 'username_password', key: 'ami_port', label: 'AMI Port', required: false, description: 'Default: 5038' },
            { credentialType: 'username_password', key: 'ami_username', label: 'AMI Username', required: true },
            { credentialType: 'username_password', key: 'ami_password', label: 'AMI Password', isEncrypted: true, required: true },
            { credentialType: 'username_password', key: 'ari_host', label: 'ARI Host/IP', required: true },
            { credentialType: 'username_password', key: 'ari_port', label: 'ARI Port', required: false, description: 'Default: 8088' },
            { credentialType: 'username_password', key: 'ari_username', label: 'ARI Username', required: true },
            { credentialType: 'username_password', key: 'ari_password', label: 'ARI Password', isEncrypted: true, required: true },
            { credentialType: 'username_password', key: 'ari_app_name', label: 'ARI App Name', required: false, description: 'Default: kisan' }
        ],
        MIKROTIK: [
            { credentialType: 'username_password', key: 'username', label: 'Username', required: true },
            { credentialType: 'username_password', key: 'password', label: 'Password', isEncrypted: true, required: true },
            { credentialType: 'api_key', key: 'base_url', label: 'Base URL', required: true }
        ],
        HUAWEI_OLT: [
            { credentialType: 'username_password', key: 'username', label: 'Username', required: true },
            { credentialType: 'username_password', key: 'password', label: 'Password', isEncrypted: true, required: true },
            { credentialType: 'api_key', key: 'base_url', label: 'OLT IP Address', required: true }
        ],
        ZTE_OLT: [
            { credentialType: 'username_password', key: 'username', label: 'Username', required: true },
            { credentialType: 'username_password', key: 'password', label: 'Password', isEncrypted: true, required: true },
            { credentialType: 'api_key', key: 'base_url', label: 'OLT IP Address', required: true }
        ],
        FORTIGATE: [
            { credentialType: 'username_password', key: 'username', label: 'Username', required: true },
            { credentialType: 'username_password', key: 'password', label: 'Password', isEncrypted: true, required: true },
            { credentialType: 'api_key', key: 'base_url', label: 'Firewall URL', required: true }
        ],
        SMS_GATEWAY: [
            { credentialType: 'api_key', key: 'api_key', label: 'API Key', required: true },
            { credentialType: 'api_key', key: 'sender_id', label: 'Sender ID', required: true },
            { credentialType: 'api_key', key: 'base_url', label: 'Base URL', required: true }
        ],
        EMAIL_SERVICE: [
            { credentialType: 'api_key', key: 'smtp_host', label: 'SMTP Host', required: true },
            { credentialType: 'api_key', key: 'smtp_port', label: 'SMTP Port', required: true },
            { credentialType: 'username_password', key: 'username', label: 'Username', required: true },
            { credentialType: 'username_password', key: 'password', label: 'Password', isEncrypted: true, required: true },
            { credentialType: 'api_key', key: 'from_email', label: 'From Email', required: true }
        ],
        // GenieACS - Only 3 fields needed
        GENIEACS: [
            { credentialType: 'basic_auth', key: 'username', label: 'Username', required: true },
            { credentialType: 'basic_auth', key: 'password', label: 'Password', isEncrypted: true, required: true },
            { credentialType: 'api_key', key: 'base_url', label: 'ACS Server URL', required: true }
        ],
        AAKASHSMS: [
            { credentialType: 'api_key', key: 'auth_token', label: 'Auth Token', isEncrypted: true, required: true },
            { credentialType: 'api_key', key: 'sender_id', label: 'Sender ID (Optional)', required: false }
        ],
        SPARROWSMS: [
            { credentialType: 'api_key', key: 'auth_token', label: 'Auth Token', isEncrypted: true, required: true },
            { credentialType: 'api_key', key: 'sender_id', label: 'Sender ID / Identity', required: true }
        ],
        KASHTRIX_SMS_GATEWAY: [
            { credentialType: 'config', key: 'sim_slot', label: 'Default SIM Slot (1 or 2, Optional)', required: false },
            { credentialType: 'config', key: 'device_id', label: 'Preferred Device ID (Optional)', required: false }
        ],
        TWILIO: [
            { credentialType: 'basic_auth', key: 'account_sid', label: 'Account SID (AC...)', required: true },
            { credentialType: 'basic_auth', key: 'auth_token', label: 'Auth Token', isEncrypted: true, required: true },
            { credentialType: 'api_key', key: 'from_number', label: 'Twilio Phone Number (+1...)', required: true },
            { credentialType: 'api_key', key: 'messaging_service_sid', label: 'Messaging Service SID (MG..., Optional)', required: false },
            { credentialType: 'api_key', key: 'voice_twiml_url', label: 'Default Voice TwiML URL (Optional)', required: false }
        ],
        NEPURIX: [
            { credentialType: 'username_password', key: 'username', label: 'Username', required: true },
            { credentialType: 'username_password', key: 'password', label: 'Password', isEncrypted: true, required: true },
            { credentialType: 'api_key', key: 'base_url', label: 'Base URL', required: true }
        ]
    },

    // Service-specific configurations
    SERVICE_CONFIGS: {
        TSHUL: {
            defaultApiVersion: 'v1',
            requiresBaseUrl: true,
            testEndpoint: '/company'
        },
        RADIUS: {
            defaultApiVersion: 'v1',
            requiresBaseUrl: true,
            testEndpoint: '/login'
        },
        YEASTAR: {
            defaultApiVersion: 'v2.0.0',
            requiresBaseUrl: true,
            testEndpoint: '/api/v2.0.0/login'
        },
        ASTERISK: {
            defaultApiVersion: 'v1',
            requiresBaseUrl: false,
            testEndpoint: '/asterisk/test'
        },
        NETTV: {
            defaultApiVersion: 'v1',
            requiresBaseUrl: true,
            testEndpoint: '/subscribers'
        },
        MIKROTIK: {
            defaultApiVersion: 'v1',
            requiresBaseUrl: true,
            testEndpoint: '/system/resource'
        },
        ESEWA: {
            defaultApiVersion: 'v1',
            requiresBaseUrl: false,
            integrationMode: 'TOKEN_BASED',
            testEndpoint: '/api/esewa/inquiry/:request_id'
        },
        KHALTI: {
            defaultApiVersion: 'v2',
            requiresBaseUrl: true,
            testEndpoint: '/merchant-transaction/'
        },
        EXTERNAL_PAYMENT: {
            defaultApiVersion: 'v1',
            requiresBaseUrl: false,
            integrationMode: 'TOKEN_BASED',
            testEndpoint: '/api/externalpayment/inquiry/:request_id'
        },
        GENIEACS: {
            defaultApiVersion: 'v1',
            requiresBaseUrl: true,
            testEndpoint: '/devices?limit=1'
        },
        AAKASHSMS: {
            defaultApiVersion: 'v4',
            requiresBaseUrl: false,
            testEndpoint: '/credit'
        },
        SPARROWSMS: {
            defaultApiVersion: 'v2',
            requiresBaseUrl: false,
            testEndpoint: '/credit'
        },
        KASHTRIX_SMS_GATEWAY: {
            defaultApiVersion: 'v1',
            requiresBaseUrl: false,
            testEndpoint: '/stats'
        },
        TWILIO: {
            defaultApiVersion: '2010-04-01',
            requiresBaseUrl: false,
            testEndpoint: '/Accounts/{AccountSid}.json'
        },
        NEPURIX: {
            defaultApiVersion: 'v1',
            requiresBaseUrl: true,
            testEndpoint: '/api/v1/company'
        }
    },

    // Service operation mappings
    SERVICE_OPERATIONS: {
        TSHUL: ['list_customers', 'create_customer', 'create_invoice', 'get_transactions'],
        RADIUS: ['list_users', 'create_user', 'update_user', 'delete_user', 'check_authentication'],
        NETTV: ['list_subscribers', 'get_subscriber', 'create_subscriber', 'add_stb', 'assign_package'],
        YEASTAR: ['list_extensions', 'get_active_calls', 'make_call', 'hangup_call', 'get_call_logs'],
        ASTERISK: ['list_extensions', 'get_active_calls', 'make_call', 'hangup_call', 'get_call_logs'],
        MIKROTIK: ['get_resources', 'get_interfaces', 'get_dhcp_leases', 'create_user', 'get_firewall_rules'],
        ESEWA: ['initiate_payment', 'verify_payment', 'get_transaction_status'],
        KHALTI: ['initiate_payment', 'verify_payment', 'lookup_transaction'],
        NEPALPAY_QR: ['generate_dynamic_qr', 'check_status', 'confirm_payment'],
        EXTERNAL_PAYMENT: ['process_payment', 'verify_payment', 'inquiry', 'get_transaction_status'],
        GENIEACS: [
            'get_devices',
            'get_device_by_serial',
            'get_device_status',
            'refresh_object',
            'create_wan_connection',
            'create_pppoe_connection',
            'configure_wifi',
            'enable_acl',
            'reboot_device',
            'factory_reset',
            'get_connected_clients',
            'trigger_firmware_upgrade',
            'get_device_tasks',
            'provision_pppoe_wifi'
        ],
        AAKASHSMS: ['send_sms', 'send_bulk_sms', 'check_credit', 'get_report'],
        SPARROWSMS: ['send_sms', 'send_bulk_sms', 'check_credit'],
        KASHTRIX_SMS_GATEWAY: ['send_sms', 'send_bulk_sms', 'check_credit', 'pair_device'],
        TWILIO: ['send_sms', 'send_bulk_sms', 'make_call', 'send_otp', 'check_balance'],
        NEPURIX: ['list_customers', 'create_customer', 'create_invoice', 'get_transactions']
    }
};
