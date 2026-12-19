# Delivery fee and depots: operations guide (D-80)

For the admin and warehouse teams. Rules and reasons: `docs/decisions.md` → D-80. APIs: `docs/API_PLAN.md` §8g.

## The setup: one central warehouse, depots by PIN

| Warehouse | Setting                                                        | Effect                                                      |
| --------- | -------------------------------------------------------------- | ----------------------------------------------------------- |
| Central   | **Serves all PINs** on, all-PINs priority 900 (low)            | Every PIN in India can be served, whatever the depots have. |
| Depot     | Serves all PINs off, service areas with the PINs it is near to | It is used for its own PINs only.                           |

- The buyer's fee uses the **nearest active** warehouse that serves the PIN. It does not change when that warehouse is paused, full for the day or out of stock.
- The goods leave from the **cheapest set** of warehouses that has the stock (three at most). The buyer pays one fee; FarmX pays for the extra shipments.
- A depot with no stock simply costs more: the central warehouse ships, the buyer pays the depot fee, and the gap shows in the margin report.

## Opening a depot

1. **GSTIN.** A depot in another state needs the company's GSTIN of that state: same PAN, first two digits = the state. Enter it on the warehouse.
   - In the home state (`SELLER_STATE_CODE`) the field may stay empty; the company GSTIN is used.
   - In another state a warehouse without its own GSTIN is **not used** for orders.
   - One GSTIN per extra state. A GSTIN with another PAN, or of another state, blocks the invoice.
2. **Create the warehouse** with its real location (latitude, longitude). Distances are measured from it.
3. **Service areas:** add the PINs it serves.
4. **Lanes:** they are built by themselves within minutes. Check Delivery Fees → Lanes, and correct the road km of important PINs.
5. **Rates:** if the depot has other costs or prices, add a cost / rate-card row for that warehouse, publish, and let a second admin approve.
6. **Stock:** move stock with a restock transfer. **A transfer between states is a supply under GST** and needs its own tax invoice and e-way bill; FarmX does not create that invoice. Ask the CA before the first one.
7. **Activate** the warehouse. New carts in its PINs use it at once.
8. **Test** with the simulator (PIN, weight): the fee warehouse must be the depot. Then place one test order and check the invoice.

## GST on the invoice

| Goods leave from | Delivery address | Tax         |
| ---------------- | ---------------- | ----------- |
| AP (37)          | AP               | CGST + SGST |
| AP (37)          | Telangana        | IGST        |
| Telangana (36)   | Telangana        | CGST + SGST |

- One invoice per shipment, with the GSTIN, state and address of the warehouse it leaves from.
- Numbers: `FX/…` for the company GSTIN, `FX36/…` for the Telangana registration. Keep `INVOICE_SERIES` at two letters: GST allows 16 characters.
- The delivery fee is billed on the first invoice of the order.
- If the cheapest split takes goods from another state than the fee warehouse, the total does not change (IGST = CGST + SGST); only the tax type on that invoice does.

## Failed delivery caused by the buyer

1. The driver or the warehouse records the failed delivery.
2. A **second person** decides: another attempt, or return. On a return they say whether the buyer caused it.
3. "Buyer caused it" → the failed-delivery charge (60 % of the full delivery fee by default, the rate frozen on the order) is taken from the refund. The buyer saw this rule in the cart and on the order.
4. The charge is never more than the refund, at most one per order, and has its own tax invoice (SAC 996511).
5. It can be waived, with a reason, when the return is settled.

## Every month: compare the fee with the real cost

- **Daily, 02:30:** completed trips are costed: driver + helper + tolls and loading + km × cost per km, shared equally by its deliveries. The km come from GPS; without GPS, twice the farthest stop. A driver statement, once settled, replaces the standard driver cost. Tolls and other expenses entered on the trip replace the standard day amount. Fuel and repair entries are not added: the cost per km already covers them.
- **Delivery margin report** (permission `delivery_margin.view`): fee, discounts, split cost and trip cost by month, warehouse, vehicle, PIN or membership tier; 92 days at most.
- **From the 3rd:** suggestions for last month, one per warehouse × vehicle type with enough trips: measured route share, base fee and minimum drops.
  1. Apply → the values go into the **draft** rates. You may change the base fee first.
  2. Request a publish. A second admin approves it.
  3. Or dismiss it with a reason.

For this to work, set the **delivery vehicle type** on every own vehicle (Fleet → Vehicles) and enter tolls on the trip. A trip without a vehicle type has no cost and is counted as "trips without cost".

## Dispatch

- **Minimum route load:** a trip with fewer stops than the vehicle type's minimum shows a hint. It never blocks the trip.
- **Waiting time:** set "free minutes" and "₹ per hour" on the driver rate card. Waiting beyond the free minutes is a line on the driver's statement. ₹0 (the default) = off.

## Go-live order

1. Migrations `20261231530000` … `20261231580200`, then `pnpm db:seed` (keys `delivery_rates.*`, `delivery_margin.view`).
2. Backfills: `backfill:variant-shipping` (order, inventory) → `backfill:warehouses` (warehouse) → `pincode-geo:import -- <csv>` → `lanes:rebuild -- --all` (logistics).
3. Enter the rates, publish, approve.
4. `lanes:rebuild -- --resend` once (inventory and warehouse get the same rates and lanes).
5. Set `DELIVERY_ENGINE_ENABLED=true` in order-service.
6. The CA confirms: GST rate on delivery (18 %, SAC 996511), invoices per state, the failed-delivery charge invoice, inter-state stock transfers.
