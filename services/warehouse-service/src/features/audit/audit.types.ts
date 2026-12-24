export type AuditTarget =
  | 'team_task'
  | 'supplier_invoice'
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
  // D-77 W12 / W21.08
  | 'transfer_claim'
  | 'transfer_doc'
  | 'transfer_lane'
  | 'replenishment'
  // D-77 W14
  | 'quality_hold'
  | 'investigation'
  | 'write_off'
  | 'vendor_return'
  // D-77 W17
  | 'return'
  // D-84
  | 'loss_case'
  // D-77 W10
  | 'cold_device'
  | 'cold_excursion'
  | 'cold_policy'
  | 'stability_policy'
  | 'cold_qualification'
  // D-67 cold-chain assets
  | 'asset'
  // D-57b fulfilment
  | 'order'
  | 'hold'
  | 'shipment'
  | 'task'
  | 'exception'
  | 'exception_rule'
  | 'reallocation'
  | 'shelf_life_rule'
  | 'fulfilment_settings'
  | 'compliance_case'
  // D-77 W20
  | 'compliance_rule'
  | 'eway_bill'
  | 'ownership_rule'
  | 'valuation_period'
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
  | 'label_reprint_request'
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
  | 'vehicle_service'
  // D-79 P7
  | 'damage_incident';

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
