const { logAudit } = require('../utils/auditLogger');

async function getRoles(req, res, next) {
  try {
    const roles = await req.prisma.role.findMany({
      select: {
        id: true,
        name: true,
        isActive: true,
        users: {
          where: {
            isDeleted: false,
            isPlatformSuperAdmin: false,
          },
          select: {
            id: true,
          },
        },
        createdAt: true,
        updatedAt: true,
      },
      orderBy: {
        createdAt: 'desc'
      }
    });

    const result = roles.map(role => ({
      id: role.id,
      name: role.name,
      isActive: role.isActive,
      description: `${role.name} role with specific permissions`,
      totalUsers: role.users.length,
      isSystem: ['Administrator', 'Manager', 'Support Agent', 'Billing Clerk', 'Customer'].includes(role.name),
      createdAt: role.createdAt,
      updatedAt: role.updatedAt
    }));

    res.json(result);
  } catch (err) {
    next(err);
  }
}

async function createRole(req, res, next) {
  try {
    const { name } = req.body;

    // Validate input
    if (!name) {
      return res.status(400).json({ message: 'Role name is required' });
    }

    // Check if role already exists
    const existingRole = await req.prisma.role.findUnique({
      where: { name }
    });

    if (existingRole) {
      return res.status(400).json({ message: 'Role already exists' });
    }

    // Create role
    const role = await req.prisma.role.create({
      data: {
        name,
        isActive: true
      }
    });

    await logAudit(req.prisma, req.user.id, 'ROLE_CREATE', { id: role.id, name: role.name }, req);

    res.status(201).json({
      success: true,
      message: 'Role created successfully',
      data: {
        id: role.id,
        name: role.name,
        isActive: true,
        totalUsers: 0,
        isSystem: false
      }
    });
  } catch (err) {
    next(err);
  }
}

async function updateRole(req, res, next) {
  try {
    const { id } = req.params;
    const { name, isActive } = req.body;

    // Check if role exists
    const existingRole = await req.prisma.role.findUnique({
      where: { id: parseInt(id) }
    });

    if (!existingRole) {
      return res.status(404).json({ message: 'Role not found' });
    }

    // Check if name is being changed and if it already exists
    if (name && name !== existingRole.name) {
      const roleWithSameName = await req.prisma.role.findUnique({
        where: { name }
      });
      
      if (roleWithSameName) {
        return res.status(400).json({ message: 'Role name already exists' });
      }
    }

    // Update role
    const updatedRole = await req.prisma.role.update({
      where: { id: parseInt(id) },
      data: {
        name: name || existingRole.name,
        isActive: isActive !== undefined ? Boolean(isActive) : existingRole.isActive
      },
      include: {
        users: {
          select: {
            id: true
          }
        }
      }
    });

    await logAudit(req.prisma, req.user.id, 'ROLE_UPDATE', { id: updatedRole.id, name: updatedRole.name, isActive: updatedRole.isActive }, req);

    res.json({
      success: true,
      message: 'Role updated successfully',
      data: {
        id: updatedRole.id,
        name: updatedRole.name,
        isActive: updatedRole.isActive,
        description: `${updatedRole.name} role with specific permissions`,
        totalUsers: updatedRole.users.length
      }
    });
  } catch (err) {
    next(err);
  }
}

async function deleteRole(req, res, next) {
  try {
    const { id } = req.params;

    // Check if role exists
    const role = await req.prisma.role.findUnique({
      where: { id: parseInt(id) },
      include: {
        users: {
          where: {
            isDeleted: false
          }
        }
      }
    });

    if (!role) {
      return res.status(404).json({ message: 'Role not found' });
    }

    // Check if role is a system role
    const systemRoles = ['Administrator', 'Manager', 'Support Agent', 'Billing Clerk', 'Customer'];
    if (systemRoles.includes(role.name)) {
      return res.status(400).json({ 
        success: false,
        message: 'System roles cannot be deleted' 
      });
    }

    // Check if role has users assigned
    if (role.users.length > 0) {
      return res.status(400).json({ 
        success: false,
        message: 'Cannot delete role with assigned users. Please reassign users first.' 
      });
    }

    // Delete role
    await req.prisma.role.delete({
      where: { id: parseInt(id) }
    });

    await logAudit(req.prisma, req.user.id, 'ROLE_DELETE', { id, name: role.name }, req);

    res.json({ 
      success: true,
      message: 'Role deleted successfully' 
    });
  } catch (err) {
    next(err);
  }
}

const UI_PERMISSION_DEFINITIONS = [
  // Dashboards (Main)
  { name: 'dashboard_overview', menuName: 'sidebar_dashboards', legacy: ['dashboard_view'] },
  { name: 'dashboard_realtime', menuName: 'sidebar_dashboards', legacy: ['dashboard_view'] },
  { name: 'dashboard_main', menuName: 'sidebar_dashboards', legacy: ['dashboard_view'] },
  { name: 'dashboard_today', menuName: 'sidebar_dashboards', legacy: ['dashboard_view'] },
  { name: 'dashboard_customer', menuName: 'sidebar_dashboards', legacy: ['dashboard_view'] },
  { name: 'dashboard_expiring', menuName: 'sidebar_dashboards', legacy: ['dashboard_view', 'dashboard_today', 'dashboard_customer'] },
  { name: 'dashboard_finance', menuName: 'sidebar_dashboards', legacy: ['dashboard_view'] },
  { name: 'dashboard_nas', menuName: 'sidebar_dashboards', legacy: ['dashboard_view'] },
  { name: 'dashboard_system_info', menuName: 'sidebar_dashboards', legacy: ['dashboard_view'] },
  { name: 'dashboard_tickets', menuName: 'sidebar_dashboards', legacy: ['dashboard_view'] },
  { name: 'dashboard_tasks', menuName: 'sidebar_dashboards', legacy: ['dashboard_view'] },
  { name: 'dashboard_billing', menuName: 'sidebar_dashboards', legacy: ['dashboard_view'] },
  { name: 'dashboard_settings', menuName: 'sidebar_system', legacy: ['settings_read'] },

  // Management
  { name: 'nav_admin_users', menuName: 'sidebar_management', legacy: ['users_read'], apiDeps: ['users_read'] },
  { name: 'nav_admin_roles', menuName: 'sidebar_management', legacy: ['roles_read'], apiDeps: ['roles_read'] },
  { name: 'nav_admin_audit_logs', menuName: 'sidebar_management', legacy: ['audit_log_read'], apiDeps: ['audit_log_read'] },
  { name: 'customers_list', menuName: 'sidebar_management', legacy: ['customer_read'], apiDeps: ['customer_read'] },
  { name: 'customers_create', menuName: 'sidebar_management', legacy: ['customer_create'], apiDeps: ['customer_create'] },
  { name: 'nav_customers_import', menuName: 'sidebar_management', legacy: ['customers_create', 'customer_create'], apiDeps: ['customer_create'] },
  { name: 'nav_branches_list', menuName: 'sidebar_management', legacy: ['branches_read'], apiDeps: ['branches_read'] },
  { name: 'nav_branches_import', menuName: 'sidebar_management', legacy: ['branches_create'], apiDeps: ['branches_create'] },
  { name: 'nav_departments_list', menuName: 'sidebar_management', legacy: ['departments_read'], apiDeps: ['departments_read'] },
  { name: 'nav_membership_list', menuName: 'sidebar_management', legacy: ['membership_read'], apiDeps: ['membership_read'] },

  // Sales & Marketing
  { name: 'nav_leads_create', menuName: 'sidebar_sales', legacy: ['lead_create'], apiDeps: ['lead_create'] },
  { name: 'leads_manage', menuName: 'sidebar_sales', legacy: ['lead_read'], apiDeps: ['lead_read'] },
  { name: 'nav_leads_qualified', menuName: 'sidebar_sales', legacy: ['lead_read'], apiDeps: ['lead_read'] },
  { name: 'nav_leads_unqualified', menuName: 'sidebar_sales', legacy: ['lead_read'], apiDeps: ['lead_read'] },
  { name: 'nav_leads_converted', menuName: 'sidebar_sales', legacy: ['lead_read'], apiDeps: ['lead_read'] },
  { name: 'nav_leads_followups', menuName: 'sidebar_sales', legacy: ['lead_read'], apiDeps: ['lead_read'] },
  { name: 'nav_leads_import', menuName: 'sidebar_sales', legacy: ['lead_create'], apiDeps: ['lead_create'] },
  { name: 'nav_leads_reports', menuName: 'sidebar_sales', legacy: ['reports_read'], apiDeps: ['reports_read'] },
  { name: 'nav_existing_isp', menuName: 'sidebar_sales', legacy: ['existingisp_read'], apiDeps: ['existingisp_read'] },
  { name: 'communication_sms_campaigns', menuName: 'sidebar_sales', legacy: ['services_manage'] },

  // Network Infrastructure
  { name: 'nav_tr069', menuName: 'sidebar_network', legacy: ['olt_read'] },
  { name: 'nav_nas_list', menuName: 'sidebar_network', legacy: ['nas_read'], apiDeps: ['nas_read'] },
  { name: 'nav_nas_create', menuName: 'sidebar_network', legacy: ['nas_create'], apiDeps: ['nas_create'] },
  { name: 'nav_disconnect_sessions', menuName: 'sidebar_network', legacy: [] },
  { name: 'radius_disconnect', menuName: 'sidebar_network', legacy: [] },

  // Access Networks
  { name: 'nav_fiber_networks', menuName: 'sidebar_access_networks', legacy: ['olt_read'], apiDeps: ['olt_read'] },
  { name: 'nav_fiber_map', menuName: 'sidebar_access_networks', legacy: ['olt_read'], apiDeps: ['olt_read'] },
  { name: 'nav_fiber_service', menuName: 'sidebar_access_networks', legacy: ['olt_read'], apiDeps: ['olt_read'] },
  { name: 'nav_fiber_olt', menuName: 'sidebar_access_networks', legacy: ['olt_read'], apiDeps: ['olt_read'] },
  { name: 'nav_fiber_splitters', menuName: 'sidebar_access_networks', legacy: ['tasks_read_self', 'olt_read'] },
  { name: 'nav_inventory_assign', menuName: 'sidebar_access_networks', legacy: ['inventory_manage'], apiDeps: ['inventory_read', 'inventory_manage'] },
  { name: 'nav_inventory_add', menuName: 'sidebar_access_networks', legacy: ['inventory_manage'], apiDeps: ['inventory_manage'] },
  { name: 'nav_inventory_bulk', menuName: 'sidebar_access_networks', legacy: ['bulk_inventory_read'], apiDeps: ['bulk_inventory_read'] },
  { name: 'nav_inventory_import', menuName: 'sidebar_access_networks', legacy: ['inventory_manage'], apiDeps: ['inventory_manage'] },
  { name: 'nav_inventory_requisition', menuName: 'sidebar_access_networks', legacy: ['nav_finance_requests', 'inventory_read', 'billing_read'], apiDeps: ['inventory_read', 'billing_read'] },
  { name: 'nav_inventory_stock_out', menuName: 'sidebar_access_networks', legacy: ['inventory_manage'], apiDeps: ['inventory_read', 'inventory_manage'] },
  { name: 'nav_inventory_stock_receive', menuName: 'sidebar_access_networks', legacy: ['inventory_read', 'inventory_manage'], apiDeps: ['inventory_read'] },
  { name: 'nav_inventory_lifecycle', menuName: 'sidebar_access_networks', legacy: ['inventory_read'], apiDeps: ['inventory_read'] },
  { name: 'nav_inventory_usage', menuName: 'sidebar_access_networks', legacy: ['inventory_read', 'inventory_manage'], apiDeps: ['inventory_usage_read'] },
  { name: 'inventory_usage_read', menuName: 'inventory', legacy: ['inventory_read'] },
  { name: 'inventory_usage_create', menuName: 'inventory', legacy: ['inventory_read', 'inventory_manage'] },
  { name: 'inventory_usage_approve', menuName: 'inventory', legacy: ['inventory_manage'] },
  { name: 'nav_inventory_vendors', menuName: 'sidebar_access_networks', legacy: ['inventory_read', 'settings_read'] },
  { name: 'inventory_assigned', menuName: 'sidebar_access_networks', legacy: [] },
  { name: 'nav_drums_list', menuName: 'sidebar_access_networks', legacy: ['drums_read'], apiDeps: ['drums_read'] },
  { name: 'nav_drums_assignments', menuName: 'sidebar_access_networks', legacy: ['drums_read'], apiDeps: ['drums_read'] },

  // Services
  { name: 'nav_services_catalog', menuName: 'sidebar_services', legacy: ['services_read'], apiDeps: ['services_read'] },
  { name: 'nav_services_settings', menuName: 'sidebar_services', legacy: ['services_manage'], apiDeps: ['services_manage'] },
  { name: 'nav_services_add', menuName: 'sidebar_services', legacy: ['services_manage'], apiDeps: ['services_manage'] },
  { name: 'nav_services_nettv', menuName: 'sidebar_services', legacy: ['services_read'], apiDeps: ['services_read'] },
  { name: 'nav_services_accounting', menuName: 'sidebar_services', legacy: ['nav_services_tshul', 'nav_services_nepurix', 'services_read'], apiDeps: ['services_read'] },
  { name: 'nav_services_tshul', menuName: 'sidebar_services', legacy: ['services_read'], apiDeps: ['services_read'] },
  { name: 'nav_services_nepurix', menuName: 'sidebar_services', legacy: ['services_read'], apiDeps: ['services_read'] },
  { name: 'nav_services_radius', menuName: 'sidebar_services', legacy: ['services_read'], apiDeps: ['services_read'] },
  { name: 'nav_services_esewa', menuName: 'sidebar_services', legacy: ['services_read'], apiDeps: ['services_read'] },
  { name: 'nav_services_aakashsms', menuName: 'sidebar_services', legacy: ['services_read'], apiDeps: ['services_read'] },
  { name: 'nav_voip', menuName: 'sidebar_services', legacy: ['nav_yeastar', 'nav_asterisk', 'asterisk_read', 'services_read'], apiDeps: ['services_read'] },
  { name: 'nav_yeastar', menuName: 'sidebar_services', legacy: [] },
  { name: 'nav_asterisk', menuName: 'sidebar_services', legacy: ['asterisk_read'], apiDeps: ['asterisk_read'] },
  { name: 'nav_external_payment', menuName: 'sidebar_services', legacy: ['services_read'], apiDeps: ['services_read'] },

  // Finance
  { name: 'nav_finance_invoices', menuName: 'sidebar_finance', legacy: ['billing_read'], apiDeps: ['billing_read'] },
  { name: 'nav_finance_invoice_ranges', menuName: 'sidebar_finance', legacy: ['billing_update'], apiDeps: ['billing_read'] },
  { name: 'nav_finance_recharge', menuName: 'sidebar_finance', legacy: ['billing_read_self', 'billing_read'] },
  { name: 'nav_finance_renewal', menuName: 'sidebar_finance', legacy: ['billing_read_self', 'billing_read'] },
  { name: 'nav_finance_requests', menuName: 'sidebar_finance', legacy: ['billing_read'], apiDeps: ['billing_read'] },
  { name: 'nav_finance_company_wallet', menuName: 'sidebar_finance', legacy: ['billing_update'] },
  { name: 'nav_finance_org_wallet', menuName: 'sidebar_finance', legacy: ['billing_update'] },
  { name: 'nav_finance_branch_wallet', menuName: 'sidebar_finance', legacy: ['billing_update', 'billing_read'] },
  { name: 'nav_finance_wallet_transactions', menuName: 'sidebar_finance', legacy: ['billing_read'] },

  // Operations & Support
  { name: 'tasks_manage', menuName: 'sidebar_operations', legacy: ['tasks_read', 'tasks_read_self'] },
  { name: 'tickets_manage', menuName: 'sidebar_support', legacy: ['tickets_read', 'tickets_read_self'] },
  { name: 'nav_tickets_create', menuName: 'sidebar_support', legacy: ['tickets_create'], apiDeps: ['tickets_create'] },
  { name: 'nav_support_software_forum', menuName: 'sidebar_support', legacy: [], apiDeps: ['support_software_forum_create', 'support_software_forum_reply'] },
  { name: 'support_software_forum_create', menuName: 'special_tickets', legacy: [] },
  { name: 'support_software_forum_reply', menuName: 'special_tickets', legacy: [] },
  { name: 'support_software_forum_status', menuName: 'special_tickets', legacy: [] },

  // System & Communications
  { name: 'nav_settings_system', menuName: 'sidebar_system', legacy: ['settings_read'] },
  { name: 'nav_settings_package', menuName: 'sidebar_system', legacy: ['settings_read'], apiDeps: ['package_plans_read', 'package_plans_create', 'package_plans_update', 'package_plans_delete'] },
  { name: 'package_plans_read', menuName: 'package_plans', legacy: ['nav_settings_package', 'settings_read'] },
  { name: 'package_plans_create', menuName: 'package_plans', legacy: ['nav_settings_package', 'settings_update'] },
  { name: 'package_plans_update', menuName: 'package_plans', legacy: ['nav_settings_package', 'settings_update'] },
  { name: 'package_plans_delete', menuName: 'package_plans', legacy: ['nav_settings_package', 'settings_update'] },
  { name: 'nav_settings_import', menuName: 'sidebar_system', legacy: ['settings_read'] },
  { name: 'nav_reports', menuName: 'sidebar_system', legacy: ['reports_read'], apiDeps: ['reports_read'] },
  { name: 'nav_reports_invoices', menuName: 'sidebar_system', legacy: [] },
  { name: 'nav_reports_collection', menuName: 'sidebar_system', legacy: [] },
  { name: 'nav_reports_general', menuName: 'sidebar_system', legacy: [] },
  { name: 'nav_system_audit_logs', menuName: 'sidebar_system', legacy: ['audit_log_read'], apiDeps: ['audit_log_read'] },
  { name: 'communication_messaging', menuName: 'sidebar_communications', legacy: [] },
  { name: 'communication_webmail', menuName: 'sidebar_communications', legacy: [] },
  { name: 'nav_comm_templates', menuName: 'sidebar_communications', legacy: ['settings_read'] },
  { name: 'communication_notifications', menuName: 'sidebar_communications', legacy: [] },
  { name: 'communication_notices', menuName: 'sidebar_communications', legacy: [] },
  { name: 'nav_comm_push', menuName: 'sidebar_communications', legacy: ['communication_notifications'] },

  // Customer Types
  { name: 'customer_types_read', menuName: 'customer_types', legacy: ['settings_read'] },
  { name: 'customer_types_create', menuName: 'customer_types', legacy: ['settings_update'] },
  { name: 'customer_types_update', menuName: 'customer_types', legacy: ['settings_update'] },
  { name: 'customer_types_delete', menuName: 'customer_types', legacy: ['settings_update'] },

  // Special Permissions - Customer Profile Action Buttons
  { name: 'customer_edit_profile', menuName: 'special_customer_actions', legacy: ['customer_update'] },
  { name: 'customer_provision_services', menuName: 'special_customer_actions', legacy: ['customer_update'] },
  { name: 'customer_create_invoice', menuName: 'special_customer_actions', legacy: ['billing_create', 'billing_update'] },
  { name: 'customer_sync_acs', menuName: 'special_customer_actions', legacy: ['customer_update'] },
  { name: 'customer_change_radius_password', menuName: 'special_customer_actions', legacy: ['customer_update'] },
  { name: 'customer_mac_reset', menuName: 'special_customer_actions', legacy: ['customer_update'] },
  { name: 'customer_reprovision_radius', menuName: 'special_customer_actions', legacy: ['customer_update'] },
  { name: 'customer_reprovision_nettv', menuName: 'special_customer_actions', legacy: ['customer_update'] },
  { name: 'customer_open_nettv', menuName: 'special_customer_actions', legacy: ['customer_read'] },
  { name: 'customer_reprovision_account', menuName: 'special_customer_actions', legacy: ['customer_update'] },
  { name: 'customer_edit_lead', menuName: 'special_customer_actions', legacy: ['lead_update'] },
  { name: 'customer_disconnect_session', menuName: 'special_customer_actions', legacy: [] },
  { name: 'customer_send_sms', menuName: 'special_customer_actions', legacy: [] },
  { name: 'customer_change_to_trial', menuName: 'special_customer_actions', legacy: [] },
  { name: 'billing_view_accounting_url', menuName: 'special_customer_actions', legacy: [] },

  // Special Permissions - Customer Module
  { name: 'export_data', menuName: 'special_customer', legacy: [] },
  { name: 'customer_detail_limited', menuName: 'special_customer', legacy: [] },
  { name: 'customer_display_activity_logs', menuName: 'special_customer', legacy: ['customer_read'] },
  { name: 'customer_hide_list_by_default', menuName: 'special_customer', legacy: [] },
  { name: 'customer_view_online_count', menuName: 'special_customer', legacy: ['customer_read'] },
  { name: 'customer_disable_excel_export_report', menuName: 'special_customer', legacy: [] },
  { name: 'customer_disable_excel_export_finance', menuName: 'special_customer', legacy: [] },
  { name: 'customer_disable_add', menuName: 'special_customer', legacy: [] },
  { name: 'customer_change_username', menuName: 'special_customer', legacy: ['customer_update'] },
  { name: 'customer_change_mobile', menuName: 'special_customer', legacy: ['customer_update'] },
  { name: 'customer_document_view', menuName: 'special_customer', legacy: ['customer_read'] },
  { name: 'customer_document_manage', menuName: 'special_customer', legacy: ['customer_update'] },
  { name: 'customer_mobile_export', menuName: 'special_customer', legacy: ['customer_read'] },
  { name: 'customer_convert_lead', menuName: 'special_customer', legacy: ['lead_update'] },
  { name: 'search_all_branches', menuName: 'special_customer', legacy: [] },
  { name: 'customer_sync_radius_expiry', menuName: 'special_customer', legacy: [] },
  { name: 'customer_restore', menuName: 'special_customer', legacy: [] },
  { name: 'allow_data_copy', menuName: 'special_customer', legacy: [] },
  { name: 'allow_customer_profile_copy', menuName: 'special_customer', legacy: [] },

  // Special Permissions - Customer Technical & Subscription
  { name: 'customer_lock_mac1', menuName: 'special_technical', legacy: ['customer_update'] },
  { name: 'customer_lock_mac2', menuName: 'special_technical', legacy: ['customer_update'] },
  { name: 'customer_disable_network_edit', menuName: 'special_technical', legacy: [] },
  { name: 'customer_disable_add_olt', menuName: 'special_technical', legacy: [] },
  { name: 'customer_disable_delete_onu', menuName: 'special_technical', legacy: [] },
  { name: 'customer_make_nas_offline', menuName: 'special_technical', legacy: ['customer_update'] },
  { name: 'sub_renew', menuName: 'special_subscription', legacy: ['billing_update', 'customer_update'] },
  { name: 'sub_disable_renew', menuName: 'special_subscription', legacy: [] },
  { name: 'sub_normal_grace', menuName: 'special_subscription', legacy: ['billing_update'] },
  { name: 'sub_special_grace', menuName: 'special_subscription', legacy: [] },
  { name: 'sub_grace_topup', menuName: 'special_subscription', legacy: ['billing_update'] },
  { name: 'sub_update_free_period', menuName: 'special_subscription', legacy: ['billing_update'] },
  { name: 'sub_revert_cancel_invoice', menuName: 'special_subscription', legacy: ['billing_update'] },
  { name: 'sub_change_end_date', menuName: 'special_subscription', legacy: ['billing_update'] },
  { name: 'sub_extend_subscription', menuName: 'special_subscription', legacy: [] },
  { name: 'sub_set_expiry_date', menuName: 'special_subscription', legacy: [] },
  { name: 'sub_adjust_order_dates', menuName: 'special_subscription', legacy: [] },
  { name: 'sub_quick_package_change', menuName: 'special_subscription', legacy: ['customer_update'] },
  { name: 'sub_add_bonus_days', menuName: 'special_subscription', legacy: ['billing_update'] },
  { name: 'sub_hold_resume', menuName: 'special_subscription', legacy: ['customer_update'] },
  { name: 'sub_disable_update_invoice', menuName: 'special_subscription', legacy: [] },
  { name: 'sub_manual_invoice', menuName: 'special_subscription', legacy: ['billing_update'] },
  { name: 'sub_update_receipt', menuName: 'special_subscription', legacy: ['billing_update'] },
  { name: 'sub_trial_period', menuName: 'special_subscription', legacy: ['customer_update'] },
  { name: 'sub_readonly', menuName: 'special_subscription', legacy: [] },

  // Special Permissions - Finance
  { name: 'finance_change_credit_to_paid', menuName: 'special_finance', legacy: ['billing_update'] },
  { name: 'finance_change_paid_to_credit', menuName: 'special_finance', legacy: ['billing_update'] },
  { name: 'finance_enable_discount_in_invoice', menuName: 'special_finance', legacy: ['billing_update'] },
  { name: 'finance_discount_up_to_50', menuName: 'special_finance', legacy: [] },
  { name: 'finance_discount_up_to_60', menuName: 'special_finance', legacy: [] },
  { name: 'finance_discount_up_to_70', menuName: 'special_finance', legacy: [] },
  { name: 'finance_discount_up_to_80', menuName: 'special_finance', legacy: [] },
  { name: 'finance_discount_up_to_90', menuName: 'special_finance', legacy: [] },
  { name: 'finance_discount_100_no_invoice', menuName: 'special_finance', legacy: [] },
  { name: 'finance_first_invoice_full_settlement', menuName: 'special_finance', legacy: [] },
  { name: 'finance_edit_paid_invoice_items', menuName: 'special_finance', legacy: [] },
  { name: 'finance_disable_remove_invoice_rows', menuName: 'special_finance', legacy: [] },
  { name: 'finance_adjust_amount', menuName: 'special_finance', legacy: ['billing_update'] },
  { name: 'finance_approve_for_gateway', menuName: 'special_finance', legacy: ['billing_update'] },
  { name: 'finance_cancel_invoice', menuName: 'special_finance', legacy: [] },
  { name: 'finance_add_payouts', menuName: 'special_finance', legacy: ['billing_update'] },
  { name: 'finance_approve_payouts', menuName: 'special_finance', legacy: ['billing_update'] },
  { name: 'finance_delete_payouts', menuName: 'special_finance', legacy: ['billing_delete'] },
  { name: 'finance_show_balance_header', menuName: 'special_finance', legacy: ['billing_read'] },
  { name: 'sms_show_credit_header', menuName: 'special_finance', legacy: [] },
  { name: 'finance_request_approvals', menuName: 'special_finance', legacy: ['billing_update'] },

  // Special Permissions - Tickets, ACS, Inventory, Network, Workforce & Customer Tabs
  { name: 'inventory_return_to_stock', menuName: 'special_inventory', legacy: [] },
  { name: 'customer_skip_dropwire', menuName: 'special_inventory', legacy: [] },
  { name: 'ticket_read_write', menuName: 'special_tickets', legacy: ['tickets_manage'] },
  { name: 'ticket_delete', menuName: 'special_tickets', legacy: ['tickets_delete'] },
  { name: 'ticket_reassign', menuName: 'special_tickets', legacy: ['tickets_manage'] },
  { name: 'ticket_close', menuName: 'special_tickets', legacy: ['tickets_manage'] },
  { name: 'acs_readonly', menuName: 'special_acs', legacy: [] },
  { name: 'network_ssh_terminal', menuName: 'special_network', legacy: ['settings_update'] },
  { name: 'workforce_approve_ot', menuName: 'special_workforce', legacy: ['users_update'] },
  { name: 'workforce_view_ot', menuName: 'special_workforce', legacy: ['users_read'] },
  { name: 'tab_customer_overview', menuName: 'customer_tabs', legacy: ['customer_read'] },
  { name: 'tab_customer_billing', menuName: 'customer_tabs', legacy: ['customer_read', 'billing_read'] },
  { name: 'tab_customer_devices', menuName: 'customer_tabs', legacy: ['customer_read'] },
  { name: 'tab_customer_usage', menuName: 'customer_tabs', legacy: ['customer_read'] },
  { name: 'tab_customer_realtime', menuName: 'customer_tabs', legacy: ['customer_read'] },
  { name: 'tab_customer_documents', menuName: 'customer_tabs', legacy: ['customer_read'] },
  { name: 'tab_customer_radius', menuName: 'customer_tabs', legacy: ['customer_read'] },
  { name: 'tab_customer_nettv', menuName: 'customer_tabs', legacy: ['customer_read'] },
  { name: 'tab_customer_support', menuName: 'customer_tabs', legacy: ['customer_read'] },
  { name: 'tab_customer_notes', menuName: 'customer_tabs', legacy: ['customer_read'] },
  { name: 'tab_customer_audit', menuName: 'customer_tabs', legacy: ['customer_read'] },
  { name: 'tab_customer_sms_logs', menuName: 'customer_tabs', legacy: ['customer_read'] }
];

let ensureUiPermissionsPromise = null;

async function ensureUiPermissionsOnce(prisma) {
  if (!ensureUiPermissionsPromise) {
    ensureUiPermissionsPromise = ensureUiPermissions(prisma).catch((err) => {
      ensureUiPermissionsPromise = null;
      console.warn('[roles] ensureUiPermissionsOnce failed:', err.message);
    });
  }
  return ensureUiPermissionsPromise;
}

async function ensureUiPermissions(prisma) {
  const existing = await prisma.permission.findMany({
    where: { name: { in: UI_PERMISSION_DEFINITIONS.map(item => item.name) } },
    select: { name: true }
  });
  const existingNames = new Set(existing.map(item => item.name));
  const missing = UI_PERMISSION_DEFINITIONS.filter(item => !existingNames.has(item.name));
  if (missing.length === 0) return;

  await prisma.permission.createMany({
    data: missing.map(({ name, menuName }) => ({ name, menuName })),
    skipDuplicates: true
  });

  const createdPermissions = await prisma.permission.findMany({
    where: { name: { in: missing.map(item => item.name) } },
    select: { id: true, name: true }
  });
  const createdByName = new Map(createdPermissions.map(item => [item.name, item.id]));
  const roles = await prisma.role.findMany({
    include: { permissions: { select: { name: true } } }
  });

  for (const role of roles) {
    const legacyNames = new Set(role.permissions.map(permission => permission.name));
    const roleLower = String(role.name || '').trim().toLowerCase();
    const isAdministrator =
      roleLower.includes('administrator') ||
      roleLower === 'admin' ||
      roleLower === 'super admin' ||
      roleLower === 'super_admin' ||
      roleLower === 'superadmin' ||
      roleLower === 'isp_admin' ||
      roleLower === 'isp admin' ||
      roleLower === 'global admin' ||
      roleLower === 'global_admin';
    const isFieldStaff = roleLower.includes('field staff') || roleLower.includes('field_staff');
    const isGlobalSupport = roleLower === 'global support' || roleLower === 'global_support';
    const isBranchAdmin = roleLower === 'branch admin' || roleLower === 'branch_admin';
    const isAccountOrInventory = roleLower.includes('account') || roleLower.includes('finance') || roleLower.includes('inventory');
    const usageRecordPerms = new Set(['nav_inventory_usage', 'inventory_usage_read', 'inventory_usage_create', 'inventory_usage_approve']);
    const stockFlowPerms = new Set(['nav_inventory_requisition', 'nav_inventory_stock_out', 'nav_inventory_stock_receive']);
    const permissionIds = missing
      .filter(definition =>
        isAdministrator ||
        definition.legacy.some(name => legacyNames.has(name)) ||
        (isFieldStaff && (definition.name === 'inventory_assigned' || definition.name === 'nav_inventory_usage' || definition.name === 'inventory_usage_read' || definition.name === 'inventory_usage_create')) ||
        ((isGlobalSupport || isBranchAdmin) && (usageRecordPerms.has(definition.name) || stockFlowPerms.has(definition.name))) ||
        (isAccountOrInventory && stockFlowPerms.has(definition.name))
      )
      .map(definition => createdByName.get(definition.name))
      .filter(Boolean);

    if (permissionIds.length > 0) {
      await prisma.role.update({
        where: { id: role.id },
        data: { permissions: { connect: permissionIds.map(id => ({ id })) } }
      });
    }
  }
}

async function getPermissions(req, res, next) {
  try {
    await ensureUiPermissions(req.prisma);
    const permissions = await req.prisma.permission.findMany({
      select: {
        id: true,
        name: true,
        menuName: true,
        createdAt: true,
        updatedAt: true
      },
      orderBy: [
        { menuName: 'asc' },
        { name: 'asc' }
      ]
    });

    // Group permissions by menuName
    const groupedPermissions = permissions.reduce((acc, permission) => {
      const menuName = permission.menuName || 'Other';
      if (!acc[menuName]) {
        acc[menuName] = [];
      }
      acc[menuName].push({
        id: permission.id,
        name: permission.name,
        description: permission.name.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase())
      });
      return acc;
    }, {});

    // Convert to array format
    const result = Object.keys(groupedPermissions).map(menuName => ({
      category: menuName,
      permissions: groupedPermissions[menuName]
    }));

    res.json({
      success: true,
      data: result
    });
  } catch (err) {
    next(err);
  }
}

async function getRolePermissions(req, res, next) {
  try {
    await ensureUiPermissions(req.prisma);
    const { id } = req.params;

    const role = await req.prisma.role.findUnique({
      where: { id: parseInt(id) },
      include: {
        permissions: {
          select: {
            id: true,
            name: true,
            menuName: true
          }
        }
      }
    });

    if (!role) {
      return res.status(404).json({ 
        success: false,
        message: 'Role not found' 
      });
    }

    // Return array of permission IDs for easy checking
    const permissionIds = role.permissions.map(p => p.id);
    
    // Also return grouped permissions for display
    const groupedPermissions = role.permissions.reduce((acc, permission) => {
      const menuName = permission.menuName || 'Other';
      if (!acc[menuName]) {
        acc[menuName] = [];
      }
      acc[menuName].push(permission);
      return acc;
    }, {});

    const categories = Object.keys(groupedPermissions).map(menuName => ({
      category: menuName,
      permissions: groupedPermissions[menuName]
    }));

    res.json({
      success: true,
      data: {
        roleId: role.id,
        roleName: role.name,
        permissions: role.permissions,
        permissionIds: permissionIds,
        categories: categories
      }
    });
  } catch (err) {
    next(err);
  }
}

async function updateRolePermissions(req, res, next) {
  try {
    const { id } = req.params;
    const { permissionIds } = req.body;

    if (!Array.isArray(permissionIds)) {
      return res.status(400).json({ 
        success: false,
        message: 'permissionIds must be an array' 
      });
    }

    // Check if role exists
    const role = await req.prisma.role.findUnique({
      where: { id: parseInt(id) }
    });

    if (!role) {
      return res.status(404).json({ 
        success: false,
        message: 'Role not found' 
      });
    }

    // Route-level UI permissions only attach narrow non-sidebar API dependencies
    // (apiDeps) so toggling one menu item never silently enables sibling sidebar items.
    const selected = await req.prisma.permission.findMany({
      where: { id: { in: permissionIds.map(pid => parseInt(pid)) } },
      select: { id: true, name: true }
    });
    const selectedNames = new Set(selected.map(permission => permission.name));
    const dependencyNames = UI_PERMISSION_DEFINITIONS
      .filter(definition => selectedNames.has(definition.name) && Array.isArray(definition.apiDeps) && definition.apiDeps.length > 0)
      .flatMap(definition => definition.apiDeps);
    const dependencies = dependencyNames.length
      ? await req.prisma.permission.findMany({
          where: { name: { in: [...new Set(dependencyNames)] } },
          select: { id: true }
        })
      : [];
    const expandedPermissionIds = [...new Set([
      ...permissionIds.map(pid => parseInt(pid)),
      ...dependencies.map(permission => permission.id)
    ])];

    // Update role permissions
    const updatedRole = await req.prisma.role.update({
      where: { id: parseInt(id) },
      data: {
        permissions: {
          set: expandedPermissionIds.map(pid => ({ id: pid }))
        }
      },
      include: {
        permissions: {
          select: {
            id: true,
            name: true,
            menuName: true
          }
        }
      }
    });

    await logAudit(req.prisma, req.user.id, 'ROLE_PERMISSIONS_UPDATE', { id, permissionIds: expandedPermissionIds }, req);

    const permissionIdsUpdated = updatedRole.permissions.map(p => p.id);

    res.json({
      success: true,
      message: 'Permissions updated successfully',
      data: {
        roleId: updatedRole.id,
        roleName: updatedRole.name,
        permissions: updatedRole.permissions,
        permissionIds: permissionIdsUpdated
      }
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  getRoles,
  createRole,
  updateRole,
  deleteRole,
  getPermissions,
  getRolePermissions,
  updateRolePermissions,
  ensureUiPermissions,
  ensureUiPermissionsOnce
};
