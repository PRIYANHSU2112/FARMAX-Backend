export type AuditTarget =
  | 'warehouse'
  | 'service_area'
  | 'zone'
  | 'rack'
  | 'bin'
  | 'dock_door'
  | 'dock_booking'
  | 'staging_area'
  | 'yard_slot'
  | 'calendar'
  | 'shift'
  | 'holiday'
  | 'storage_rule'
  | 'staff'
  // D-57 stock
  | 'stock_receipt'
  | 'stock_batch'
  | 'stock_position'
  | 'stock_adjustment'
  | 'stock_lifecycle'
  | 'stock_threshold'
  | 'stock_settings'
  | 'stock_cutover'
  | 'vendor'
  | 'restock_request'
  | 'transfer'
  // D-67 cold-chain assets
  | 'asset'
  // D-57b fulfilment
  | 'order'
  | 'hold'
  | 'shipment'
  | 'task'
  | 'exception'
  | 'reallocation'
  | 'shelf_life_rule'
  | 'fulfilment_settings'
  | 'compliance_case'
  // D-57b dispatch
  | 'trip'
  // D-57b routing / planning
  | 'routing_rule'
  | 'routing_settings'
  | 'routing_throttle'
  | 'backorder'
  | 'atp_settings'
  // D-62 gate & weighbridge
  | 'gate_shipment'
  | 'gate_entry'
  | 'gate_document'
  | 'gate_pass'
  | 'weighment'
  | 'weigh_scale'
  | 'gate_settings'
  | 'asn'
  | 'gate_visitor'
  | 'outward_material'
  | 'security_check'
  // D-74
  | 'approval_rule'
  | 'receiving'
  | 'receiving_variance'
  | 'debit_note'
  | 'receiving_disposal'
  | 'label_consignment'
  | 'label_job'
  | 'label'
  | 'label_print_job'
  | 'barcode_map'
  | 'floor_task'
  | 'floor_approval'
  | 'putaway_strategy'
  | 'count_task'
  | 'count_schedule'
  | 'alert'
  // D-75 picking, packing, dispatch, fleet
  | 'short_pick'
  | 'pick_wave'
  | 'pick_container'
  | 'pack_station'
  | 'pack_material'
  | 'pack_material_request'
  | 'package'
  | 'shipment_document'
  | 'courier_consignment'
  | 'tracking_link'
  | 'trip_cost'
  | 'vehicle_service';

export interface AuditEntry {
  action: string;
  targetType: AuditTarget;
  targetId: string;
  before?: object | null;
  after?: object | null;
  reason?: string | null;
}

/** Who did it, from where. `userId` null = a system actor (event consumer, job). */
export interface Actor {
  userId: string | null;
  ip: string | null;
  requestId: string | null;
}
