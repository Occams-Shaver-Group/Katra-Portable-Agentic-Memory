/** Outcome sink for working-memory eviction decisions (Memory Access port). */
export interface WorkingMemoryOutcomePort {
  recordEvictionOutcome(stateKey: string, itemId: string, expected: number, actual: number): void;
}
const noopPort: WorkingMemoryOutcomePort = { recordEvictionOutcome() {} };
let port: WorkingMemoryOutcomePort = noopPort;
export function setWorkingMemoryOutcomePort(next: WorkingMemoryOutcomePort): void { port = next; }
export function getWorkingMemoryOutcomePort(): WorkingMemoryOutcomePort { return port; }
export function resetWorkingMemoryOutcomePort(): void { port = noopPort; }
