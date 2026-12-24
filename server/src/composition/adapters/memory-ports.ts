import { setWorkingMemoryOutcomePort } from '../../services/memory/working-memory-outcome-port.js';
import { setMemoryIngestHooks } from '../../services/memory/memory-ingest-hooks.js';
import { DecisionActionService } from '../../services/processing/decision-action-service.js';
import { affectEngine, stimulusFromContent } from '../../services/processing/affect-engine.js';
import { pinAffect } from '../../services/integration/agmt-affect-client.js';
import { backgroundProcessor } from '../../services/processing/background-processor.js';

/** Wire the Memory Access ports to their real block implementations (idempotent). */
export function registerMemoryPorts(): void {
  setWorkingMemoryOutcomePort({
    recordEvictionOutcome(stateKey, itemId, expected, actual) {
      try {
        DecisionActionService.get_instance().recordOutcome(stateKey, itemId, expected, actual);
      } catch { /* non-critical, as before */ }
    },
  });

  setMemoryIngestHooks({
    async observeAffect(userId, content) {
      const stimulus = stimulusFromContent(content);
      return stimulus
        ? await affectEngine.observe(userId, stimulus)
        : await affectEngine.getState(userId);
    },
    shouldPin(snapshot) { return affectEngine.shouldPin(snapshot); },
    signatureFor(snapshot) { return affectEngine.signatureFor(snapshot); },
    markPinned(snapshot) { affectEngine.markPinned(snapshot); },
    pinAffect(externalId, signature, opts) {
      return pinAffect(externalId, signature as Parameters<typeof pinAffect>[1], opts);
    },
    triggerBackgroundProcessing() { void backgroundProcessor.processUnprocessedEvents(); },
  });
}
