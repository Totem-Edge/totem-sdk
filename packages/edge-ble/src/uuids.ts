/**
 * Canonical BLE mesh GATT identifiers (RFC-0018 §6.1).
 *
 * One triple for both repos: the service UUID is the one the Hawk bridge has
 * always advertised, and RX/TX extend its base UUID rather than starting a
 * second namespace. Central and peripheral implementations must use these
 * values instead of inventing their own (RFC-091 D14).
 */
export const BLE_MESH_SERVICE_UUID = '6d696e69-6d61-0001-8000-00805f9b34fb';
/** Central → peripheral writes. */
export const BLE_MESH_RX_UUID = '6d696e69-6d61-0002-8000-00805f9b34fb';
/** Peripheral → central notifications. */
export const BLE_MESH_TX_UUID = '6d696e69-6d61-0003-8000-00805f9b34fb';
