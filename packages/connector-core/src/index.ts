export {
  ConnectorContractSpecSchema,
  ConnectorKindSchema,
  SandboxTierSchema,
  RiskClassSchema,
  NetworkDependencySchema,
  OperationSpecSchema,
  AuthSpecSchema,
} from './types.js';
export type {
  ConnectorContractSpec,
  ConnectorResult,
  ConnectorModule,
  ConnectorCapabilityDescriptor,
  ConnectorExecuteContext,
  OperationSpec,
  RiskClass,
  NetworkDependency,
  CourseEvent,
} from './types.js';

export { canonicalJsonStringify, sha256Hex, computePermissionsDigest, collectSpecPermissions, buildCapabilityDescriptors } from './utils.js';
export { ConnectorManager } from './connector-manager.js';
export type { ConnectorManagerOptions, ConnectorOutcomeInfo } from './connector-manager.js';
export { TierPConnectorHost } from './tier-p-host.js';
export type { TierPConnectorHostOptions, TierWHost } from './tier-p-host.js';
export { WasmSandbox, DEFAULT_ADD_WASM_BYTES } from './wasm-sandbox.js';
export type { WasmSandboxOptions } from './wasm-sandbox.js';
export { PackageVerifier, verifyPackageDir } from './package-verifier.js';
export type {
  VerifyManifestInput,
  VerifyManifestResult,
  CanAutoInstallInput,
  CanAutoInstallResult,
  PackageVerifierOptions,
} from './package-verifier.js';
export {
  createBuiltinConnectors,
  createFileLocalConnector,
  createScheduleIcsConnector,
  parseIcsCalendar,
  parseCsvSchedule,
  parseSchedule,
  createCampusConnector,
} from './builtin/index.js';
export type { BuiltinConnectorsOptions } from './builtin/index.js';
export type { FileLocalConnectorOptions, IcsParseOptions, ParseScheduleInput, CampusConnectorOptions, CampusPlatform } from './builtin/index.js';
