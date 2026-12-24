import { setWorkingMemoryOutcomePort } from '../../services/memory/working-memory-outcome-port.js';
import { DecisionActionService } from '../../services/processing/decision-action-service.js';

/** Wire the Memory Access ports to their real block implementations (idempotent). */
export function registerMemoryPorts(): void {
  setWorkingMemoryOutcomePort({
    recordEvictionOutcome(stateKey, itemId, expected, actual) {
      try {
        DecisionActionService.get_instance().recordOutcome(stateKey, itemId, expected, actual);
      } catch { /* non-critical, as before */ }
    },
  });
}
