// OPC UA register map for the laser integrator — the VENDOR'S REAL NODE LIST.
//
// Source: the integrator's own "OPC SERVER" panel + node value monitor, photos
// in opcua-poc/media/ (IMG_20261228_151130.jpg, IMG_20261228_151133.jpg,
// 1798446127000.jpg). The vendor's integrator (JAL — Jaya Alfa Laser) is an
// OPC UA CLIENT that maps these nodes onto the laser PLC's M-memory (the PLC
// column). All nodes are addressed as ns=3;i=1001…1014 on their Prosys test
// server (opc.tcp://LENOVONADI:53530/OPCUA/SimulationServer).
//
// Roles (corrected 2026-12-28 — the vault notes got this backwards):
//   apps/gateway (on the MES machine)          = OPC UA server, the shared register board
//   MES application (apps/mes-client)          = local OPC UA client
//   vendor laptop integrator (apps/vendor-sim) = remote OPC UA client (client-only
//                                                by the vendor's own requirement)
//
// `writtenBy` is the ownership table: "mes" = written by the MES local client,
// "integrator" = written by the vendor's client. The gateway itself is a dumb
// board and does not enforce ownership.
//
// ASSUMPTIONS to confirm with the vendor (see design doc "Open questions"):
//   - serialNumber carries the 26–28 digit DataMatrix payload string
//     (the vendor's test value "CONTOH MATRIX 1" suggests it is Matrix 1).
//   - partName carries the human-readable part number (test value "ALU1").
//   - matrix2..4 are additional mark-content strings (unused by the POC).
//   - cycleStart is written by the integrator (the robot starts the cycle per
//     the 2026-12-08 meeting — the MES does NOT send it).
//   - readyToMark is an integrator-reported precondition (machine ready).
//   - regReset is MES → laser: pulse after saveAck to reset the registers.
//   - vision verdict is the pair visionOk / visionNg (both false = pending).

export const NAMESPACE_URI = "urn:laser-poc:integrator";
/** The vendor's node IDs are ns=3;i=…; the gateway pads its namespace table to match. */
export const VENDOR_NAMESPACE_INDEX = 3;
/** Filler namespace registered only to push our URI onto namespace index 3. */
export const NAMESPACE_PAD_URI = "urn:laser-poc:pad";
export const OBJECT_FOLDER = "LaserCell";
export const DEFAULT_OPCUA_PORT = 4840;
export const DEFAULT_OPCUA_ENDPOINT = `opc.tcp://localhost:${DEFAULT_OPCUA_PORT}`;

export type RegisterKey =
  | "markingMode"
  | "readyRead"
  | "serialNumber"
  | "cycleStart"
  | "partName"
  | "readyToMark"
  | "markingComp"
  | "visionOk"
  | "visionNg"
  | "saveAck"
  | "regReset"
  | "matrix2"
  | "matrix3"
  | "matrix4";

export type RegisterValueType = "Boolean" | "String";
export type RegisterWriter = "mes" | "integrator";

export interface RegisterDef {
  key: RegisterKey;
  /** BrowseName on the vendor's node list (spaces included, exactly as shown). */
  browseName: string;
  /** Numeric node id: ns=3;i=<nodeId>. */
  nodeId: number;
  /** Vendor's PLC address column (the laser PLC memory the integrator maps to). */
  plc: string;
  dataType: RegisterValueType;
  writtenBy: RegisterWriter;
  /** Handshake step from the 2026-12-08 meeting (1..6), where it maps cleanly. */
  step?: number;
  description: string;
}

export const REGISTERS: Record<RegisterKey, RegisterDef> = {
  markingMode: {
    key: "markingMode",
    browseName: "Marking Mode",
    nodeId: 1001,
    plc: "M624",
    dataType: "Boolean",
    writtenBy: "mes",
    step: 1,
    description: "① MES → laser: MES ready, marking allowed",
  },
  readyRead: {
    key: "readyRead",
    browseName: "Ready Read",
    nodeId: 1002,
    plc: "M535",
    dataType: "Boolean",
    writtenBy: "integrator",
    step: 2,
    description: "② laser → MES: integrator healthy, ready to read the data",
  },
  serialNumber: {
    key: "serialNumber",
    browseName: "Serial Number",
    nodeId: 1003,
    plc: "M516",
    dataType: "String",
    writtenBy: "mes",
    step: 3,
    description:
      "③ MES → laser: the DataMatrix payload (26–28 digits, no separators). Assumed — vendor's test value is 'CONTOH MATRIX 1'.",
  },
  cycleStart: {
    key: "cycleStart",
    browseName: "Cycle Start",
    nodeId: 1004,
    plc: "M625",
    dataType: "Boolean",
    writtenBy: "integrator",
    description:
      "laser → MES: cycle started (robot starts the cycle per the meeting — MES does NOT send cycle-start)",
  },
  partName: {
    key: "partName",
    browseName: "Part Name",
    nodeId: 1005,
    plc: "M500-503",
    dataType: "String",
    writtenBy: "mes",
    description: "MES → laser: human-readable part name/number (vendor's test value 'ALU1')",
  },
  readyToMark: {
    key: "readyToMark",
    browseName: "Ready To Mark",
    nodeId: 1006,
    plc: "M533",
    dataType: "Boolean",
    writtenBy: "integrator",
    description: "laser → MES: machine ready to mark (precondition flag)",
  },
  markingComp: {
    key: "markingComp",
    browseName: "Marking Comp",
    nodeId: 1007,
    plc: "M536",
    dataType: "Boolean",
    writtenBy: "integrator",
    step: 4,
    description:
      "④ laser → MES: marking complete — arrives BEFORE the vision result; MES's trigger to save the record",
  },
  visionOk: {
    key: "visionOk",
    browseName: "Vision OK",
    nodeId: 1008,
    plc: "M580",
    dataType: "Boolean",
    writtenBy: "integrator",
    step: 5,
    description: "⑤ laser → MES: vision verdict OK (both visionOk and visionNg false = pending)",
  },
  visionNg: {
    key: "visionNg",
    browseName: "Vision NG",
    nodeId: 1009,
    plc: "M581",
    dataType: "Boolean",
    writtenBy: "integrator",
    step: 5,
    description: "⑤ laser → MES: vision verdict NG (replaces the provisional VisionDone flag)",
  },
  saveAck: {
    key: "saveAck",
    browseName: "Save Ack",
    nodeId: 1010,
    plc: "M626",
    dataType: "Boolean",
    writtenBy: "mes",
    step: 6,
    description: "⑥ MES → laser: record saved; then MES pulses Reg Reset",
  },
  regReset: {
    key: "regReset",
    browseName: "Reg Reset",
    nodeId: 1011,
    plc: "M534",
    dataType: "Boolean",
    writtenBy: "mes",
    description:
      "MES → laser: pulse to reset the registers after Save Ack (the meeting's 'then MES resets the registers')",
  },
  matrix2: {
    key: "matrix2",
    browseName: "Matrix 2",
    nodeId: 1012,
    plc: "M516",
    dataType: "String",
    writtenBy: "mes",
    description: "MES → laser: additional mark-content string (vendor's test value 'CONTOH MATRIX3'); unused by the POC",
  },
  matrix3: {
    key: "matrix3",
    browseName: "Matrix 3",
    nodeId: 1013,
    plc: "M516",
    dataType: "String",
    writtenBy: "mes",
    description: "MES → laser: additional mark-content string (vendor's test value 'CONTOH MATRIX2'); unused by the POC",
  },
  matrix4: {
    key: "matrix4",
    browseName: "Matrix 4",
    nodeId: 1014,
    plc: "M516",
    dataType: "String",
    writtenBy: "mes",
    description: "MES → laser: additional mark-content string; unused by the POC",
  },
};

export const ALL_REGISTER_KEYS = Object.keys(REGISTERS) as RegisterKey[];

export const MES_WRITTEN: RegisterKey[] = ALL_REGISTER_KEYS.filter(
  (k) => REGISTERS[k].writtenBy === "mes",
);

export const INTEGRATOR_WRITTEN: RegisterKey[] = ALL_REGISTER_KEYS.filter(
  (k) => REGISTERS[k].writtenBy === "integrator",
);

export const BOOLEAN_REGISTERS: RegisterKey[] = ALL_REGISTER_KEYS.filter(
  (k) => REGISTERS[k].dataType === "Boolean",
);

/** Node id matching the vendor's config: numeric id under the namespace index. */
export function nodeIdFor(key: RegisterKey, namespaceIndex: number): string {
  return `ns=${namespaceIndex};i=${REGISTERS[key].nodeId}`;
}

export type FlagValues = Record<RegisterKey, boolean | string>;

export function defaultFlagValues(): FlagValues {
  return {
    markingMode: false,
    readyRead: false,
    serialNumber: "",
    cycleStart: false,
    partName: "",
    readyToMark: false,
    markingComp: false,
    visionOk: false,
    visionNg: false,
    saveAck: false,
    regReset: false,
    matrix2: "",
    matrix3: "",
    matrix4: "",
  };
}
