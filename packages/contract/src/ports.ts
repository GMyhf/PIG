export interface CapabilityGatewayLike {
  [key: string]: any;
  invoke(capabilityId: string, input?: any, opts?: any): Promise<any>;
}

export interface PolicyAuthorizer {
  [key: string]: any;
  authorize(...args: any[]): any;
  evaluateRisk?(...args: any[]): any;
  assessRisk?(...args: any[]): any;
}

export interface VaultPort {
  [key: string]: any;
  putSecret(...args: any[]): any;
  getSecret(...args: any[]): any;
  deleteSecret?(...args: any[]): any;
  resolveRef?(...args: any[]): any;
}

export interface EventPublisher {
  [key: string]: any;
  publish(...args: any[]): any;
}

export interface MemoryPort {
  [key: string]: any;
  propose(...args: any[]): any;
  query(...args: any[]): any;
  graphQuery?(...args: any[]): any;
  feedback?(...args: any[]): any;
  history?(...args: any[]): any;
  batchOps?(...args: any[]): any;
  rollbackBatch?(...args: any[]): any;
  queryCoreSlot?(...args: any[]): any;
}

export interface DataCorePort {
  [key: string]: any;
  putBlob?(...args: any[]): any;
  getBlob?(...args: any[]): any;
  getBlobByVersion?(...args: any[]): any;
  createObject?(...args: any[]): any;
  newVersion?(...args: any[]): any;
  readObject(...args: any[]): any;
  pin?(...args: any[]): any;
  unpin?(...args: any[]): any;
  resolveRef?(...args: any[]): any;
}

export interface EnergyReader {
  [key: string]: any;
  getPowerSnapshot(...args: any[]): any;
  estimateCostWattMs?(...args: any[]): any;
  checkBudget?(...args: any[]): any;
}

export interface ProviderPort {
  [key: string]: any;
  complete(...args: any[]): any;
  stream?(...args: any[]): any;
  resolveTarget?(...args: any[]): any;
}
